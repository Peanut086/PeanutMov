#!/usr/bin/env node
/**
 * F08 开发用的假 DLNA MediaRenderer（仅本机/局域网取证用，不进产物）。
 *
 * 作用：在没有真实电视的环境里，把 App 侧的 SSDP 发现 → device description 解析 →
 * AVTransport SOAP（SetAVTransportURI / Play / Pause / Seek / Stop）→ 手机 LAN 媒体服务
 * 取流这四段链路分段钉死，每段都在 stdout 留可核对的读数。
 *
 * 用法：node scripts/dlna-fake-renderer.cjs [--name 假电视] [--http 19001] [--report out.json]
 * 关掉：Ctrl+C（会补发 by-bye 并落 report）
 */
const dgram = require('dgram');
const http = require('http');
const os = require('os');

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const NAME = flag('name', 'PeanutFakeTV');
const HTTP_PORT = Number(flag('http', 19001));
const REPORT = flag('report', '');
const UUID = 'uuid:peanut-fake-tv-0001';
const MULTICAST = '239.255.255.250';

function localIPv4() {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal && a.address.startsWith('192.168.')) return a.address;
    }
  }
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) if (a.family === 'IPv4' && !a.internal) return a.address;
  }
  return '127.0.0.1';
}

const HOST = localIPv4();
const BASE = `http://${HOST}:${HTTP_PORT}`;
const events = [];
const state = { uri: '', meta: '', transport: 'NO_MEDIA_PRESENT', positionSec: 0, playing: false };

function log(kind, detail) {
  const line = { at: new Date().toISOString(), kind, ...detail };
  events.push(line);
  console.log(`[${kind}] ${JSON.stringify(detail)}`);
}

const DESCRIPTION = `<?xml version="1.0" encoding="utf-8"?>
<root xmlns="urn:schemas-upnp-org:device-1-0">
  <specVersion><major>1</major><minor>0</minor></specVersion>
  <device>
    <deviceType>urn:schemas-upnp-org:device:MediaRenderer:1</deviceType>
    <friendlyName>${NAME}</friendlyName>
    <manufacturer>PeanutMov</manufacturer>
    <UDN>${UUID}</UDN>
    <serviceList>
      <service>
        <serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>
        <serviceId>urn:upnp-org:serviceId:AVTransport</serviceId>
        <controlURL>/AVTransport/control</controlURL>
        <eventSubURL>/AVTransport/event</eventSubURL>
      </service>
      <service>
        <serviceType>urn:schemas-upnp-org:service:RenderingControl:1</serviceType>
        <serviceId>urn:upnp-org:serviceId:RenderingControl</serviceId>
        <controlURL>/RenderingControl/control</controlURL>
      </service>
      <service>
        <serviceType>urn:schemas-upnp-org:service:ConnectionManager:1</serviceType>
        <serviceId>urn:upnp-org:serviceId:ConnectionManager</serviceId>
        <controlURL>/ConnectionManager/control</controlURL>
      </service>
    </serviceList>
  </device>
</root>`;

/* ---------- SSDP：收 M-SEARCH、发 alive / byebye ---------- */

function ssdpMessage(st) {
  return [
    'NOTIFY * HTTP/1.1',
    `HOST: ${MULTICAST}:1900`,
    'CACHE-CONTROL: max-age=1800',
    'LOCATION: ' + BASE + '/description.xml',
    'NTS: ssdp:alive',
    'NT: ' + st,
    'USN: ' + UUID + '::' + st,
    'SERVER: Linux/5.10 UPnP/1.0 PeanutFakeTV/1.0',
    '',
    '',
  ].join('\r\n');
}

const msearch = dgram.createSocket('udp4');
msearch.on('message', (buf, rinfo) => {
  const text = buf.toString('latin1');
  if (!/^M-SEARCH/m.test(text)) return;
  const st = (text.match(/^ST:\s*(.+)$/im) || [])[1] ? text.match(/^ST:\s*(.+)$/im)[1].trim() : 'ssdp:all';
  const targets = st === 'ssdp:all'
    ? ['upnp:rootdevice', UUID + '::upnp:rootdevice', st + '::' + UUID]
    : [st, UUID + '::' + st];
  for (const t of targets) {
    const body = [
      'HTTP/1.1 200 OK',
      'CACHE-CONTROL: max-age=1800',
      'DATE: ' + new Date().toUTCString(),
      'EXT:',
      'LOCATION: ' + BASE + '/description.xml',
      'SERVER: Linux/5.10 UPnP/1.0 PeanutFakeTV/1.0',
      'ST: ' + (t.includes('::') ? t.split('::')[0] : t),
      'USN: ' + t,
      '',
      '',
    ].join('\r\n');
    msearch.send(Buffer.from(body, 'latin1'), rinfo.port, rinfo.address);
  }
  log('msearch', { from: `${rinfo.address}:${rinfo.port}`, st });
});
msearch.on('error', (e) => log('msearch_error', { code: e.code, message: e.message }));
msearch.bind(1900, () => {
  try {
    msearch.addMembership(MULTICAST, HOST);
    msearch.setMulticastTTL(2);
  } catch (e) {
    log('membership_failed', { message: e.message });
  }
  log('ready', { host: HOST, description: BASE + '/description.xml', udp: 1900 });
});

const alive = dgram.createSocket('udp4');
alive.bind(() => {
  alive.setBroadcast(true);
  const beat = () => {
    for (const st of ['upnp:rootdevice', UUID, UUID + '::urn:schemas-upnp-org:device:MediaRenderer:1']) {
      const buf = Buffer.from(ssdpMessage(st), 'latin1');
      alive.send(buf, 0, buf.length, 1900, MULTICAST);
    }
  };
  beat();
  const timer = setInterval(beat, 60000);
  alive.on('close', () => clearInterval(timer));
});

/* ---------- HTTP：description + SOAP 控制 + 主动取流验证 ---------- */

function soapFault(text, code, message) {
  return `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>
<s:Fault><faultcode>s:Client</faultcode><faultString>${message}</faultString>
<detail><UPnP><errorcode>${code}</errorcode><errorDescription>${message}</errorDescription></UPnP></detail></s:Fault></s:Body></s:Envelope>`;
}

function firstTag(text, tag) {
  const m = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i').exec(text);
  return m ? m[1].trim() : '';
}

function fetchMedia(url) {
  // 拿到 URI 后真的去取一段流：这既验证手机 LAN 媒体服务可达，也验证 Range 语义。
  // 按协议选库：`http.get('https://…')` 在调用点是同步抛的，会把整个渲染器进程带走，
  // 而投屏交接给电视的第一跳就是 https 直连源，必须留读数而不是留一个死进程。
  const started = Date.now();
  let lib;
  try {
    const proto = new URL(url).protocol;
    if (proto === 'http:') lib = http;
    else if (proto === 'https:') lib = require('https');
    else return log('media_fetch_skip', { proto });
  } catch (e) {
    return log('media_fetch_error', { message: String((e && e.message) || e) });
  }
  let req;
  try {
    req = lib.get(
      url,
      { headers: { Range: 'bytes=0-65535' }, timeout: 8000 },
      (res) => {
        let bytes = 0;
        res.on('data', (c) => {
          bytes += c.length;
          if (bytes > 2_000_000) req.destroy();
        });
        res.on('end', () => log('media_fetch', { status: res.statusCode, bytes, ms: Date.now() - started, contentType: res.headers['content-type'] }));
        res.on('close', () => log('media_fetch', { status: res.statusCode, bytes, ms: Date.now() - started, closed: true }));
      },
    );
    req.on('error', (e) => log('media_fetch_error', { message: e.message, code: e.code }));
  } catch (e) {
    log('media_fetch_error', { message: String((e && e.message) || e) });
  }
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url.startsWith('/description.xml')) {
    res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"', SERVER: 'Linux/5.10 UPnP/1.0 PeanutFakeTV/1.0' });
    res.end(DESCRIPTION);
    log('description_served', { from: req.socket.remoteAddress });
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(404).end('nope');
    return;
  }
  let body = '';
  req.on('data', (c) => {
    body += c;
    if (body.length > 2_000_000) req.destroy();
  });
  req.on('end', () => {
    const action = (req.headers.soapaction || '').replace(/^"|"$/g, '').split('#').pop();
    if (!/AVTransport/.test(req.url) && !/AVTransport/.test(req.headers.soapaction || '')) {
      res.writeHead(200, { 'Content-Type': 'text/xml' });
      res.end(`<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:${action}Response xmlns:u="urn:schemas-upnp-org:service:RenderingControl:1"/></s:Body></s:Envelope>`);
      log('control_other', { action, path: req.url });
      return;
    }
    const sid = firstTag(body, 'InstanceID') || '0';
    if (action === 'SetAVTransportURI') {
      state.uri = firstTag(body, 'CurrentURI');
      state.meta = firstTag(body, 'CurrentURIMetaData');
      state.transport = 'STOPPED';
      state.positionSec = 0;
      state.playing = false;
      log('set_uri', { sid, uri: state.uri, metaChars: state.meta.length });
      fetchMedia(state.uri);
    } else if (action === 'Play') {
      state.playing = true;
      state.transport = 'PLAYING';
      log('play', { sid, speed: firstTag(body, 'Speed') || '1' });
    } else if (action === 'Pause') {
      state.playing = false;
      state.transport = 'PAUSED_PLAYBACK';
      log('pause', { sid });
    } else if (action === 'Stop') {
      state.playing = false;
      state.transport = 'STOPPED';
      log('stop', { sid });
    } else if (action === 'Seek') {
      const unit = firstTag(body, 'Unit');
      const target = firstTag(body, 'Target');
      if (unit === 'REL_TIME') {
        const parts = String(target).split(':').map(Number);
        if (parts.length === 3 && parts.every(Number.isFinite)) state.positionSec = parts[0] * 3600 + parts[1] * 60 + parts[2];
      }
      log('seek', { sid, unit, target, positionSec: state.positionSec });
    } else if (action === 'GetTransportInfo') {
      res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' });
      res.end(envelope(`<u:GetTransportInfoResponse xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><CurrentTransportState>${state.transport}</CurrentTransportState><CurrentTransportStatus>OK</CurrentTransportStatus><CurrentSpeed>${state.playing ? '1' : 'STOP'}</CurrentSpeed></u:GetTransportInfoResponse>`));
      return;
    } else if (action === 'GetPositionInfo') {
      const clock = hms(state.positionSec);
      res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' });
      res.end(envelope(`<u:GetPositionInfoResponse xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><Track>1</Track><RelTime>${clock}</RelTime><AbsTime>${clock}</AbsTime><TrackDuration>01:00:00</TrackDuration><TrackURI>${escapeXml(state.uri)}</TrackURI></u:GetPositionInfoResponse>`));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' });
    res.end(envelope(`<u:${action}Response xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"/>`));
  });
});

function envelope(body) {
  return `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>${body}</s:Body></s:Envelope>`;
}
function escapeXml(text) {
  return String(text).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
}
function hms(sec) {
  const s = Math.max(0, Math.round(sec));
  return [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60].map((n) => String(n).padStart(2, '0')).join(':');
}

setInterval(() => {
  if (state.playing) state.positionSec += 1;
}, 1000);

server.listen(HTTP_PORT, '0.0.0.0', () => log('http_ready', { port: HTTP_PORT }));

function shutdown(signal) {
  log('shutdown', { signal });
  const bye = [
    'NOTIFY * HTTP/1.1',
    `HOST: ${MULTICAST}:1900`,
    'CACHE-CONTROL: max-age=0',
    'NTS: ssdp:byebye',
    'NT: upnp:rootdevice',
    'USN: ' + UUID + '::upnp:rootdevice',
    '',
    '',
  ].join('\r\n');
  try {
    alive.send(Buffer.from(bye, 'latin1'), 0, bye.length, 1900, MULTICAST);
  } catch (e) {
    /* socket 已关，忽略 */
  }
  if (REPORT) {
    require('fs').writeFileSync(REPORT, JSON.stringify({ host: HOST, base: BASE, state, events }, null, 2), 'utf8');
    console.log('report written:', REPORT);
  }
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
