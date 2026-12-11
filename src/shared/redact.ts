/**
 * JS 侧统一脱敏口径（A7③，2026-12-01）
 *
 * <h3>为什么要有这个文件</h3>
 * 此前 JS 里同时躺着四套凭据名单：`backupService` 的 `SENSITIVE_META_KEY`（含同名私有
 * `redactUrl`）、`noticeOrigin` 的 cookie/具名键引擎、`logBus.serialize` 与 `logger.sanitize`
 * 的两处行内正则。名单彼此不同、谁也不覆盖谁，于是同一条日志在原生文件里是
 * `Cookie=__pus=***`，在日志页复制出来可能是原文。这里把**结构级**（按键名剔除整项）与
 * **文本级**（只打值、留键名）两类能力收在一处，四处调用方从此共用一份口径。
 *
 * <h3>与原生的关系</h3>
 * 权威口径在 `android/app/src/main/java/com/qoder/cinema/LogRedactor.java`（自 `6f86e42` 起
 * 在写入、导出、崩溃导出三处生效，`LogRedactorTest` 覆盖）。本文件刻意对齐它的四条判定：
 * 只替换值不动键名与结构、cookie 值区逐对处理且属性名保留、签名形状门控、诊断字段白名单豁免。
 * 未移植的名单项见 `CREDENTIAL_KEY` 末尾注释。
 *
 * <h3>本文件不做什么</h3>
 * 不脱敏主机名与路径（换域名就无法定位是哪个源坏了），也不追求不可逆——目标是
 * 「分享出去的日志与截图不再携带账号凭据」，同时诊断能力不打折。
 */
import { redactUrl } from '@/shared/url';

/* ------------------------------------------------------------------ *
 * 结构级：备份导出用的「按键名剔除整项」
 * ------------------------------------------------------------------ */

/**
 * 凭据类 header / query 参数名（导出脱敏时命中即剔除整项）。
 *
 * 两组口径不同，不是历史遗留：
 * - 前半**无边界**（`token` 命中 `accessToken`）——A4 立名单时的六类键名一直这么认的，
 *   加边界会把驼峰连写的 `accessToken` / `XCookie` 这类放出去，是回归；
 * - 后半**带分隔符边界**（`sign` 必须自成一段）——签名类键名都是短词，无边界会把
 *   `design`、`assigned`、`signal`、`signature-algorithm` 之外的正常配置键一起误杀。
 *
 * 收进来的理由是备份侧此前只认「凭据本身」，不认「凭据的签名」：`auth_key=`（阿里系防盗链）、
 * `sign=`（腾讯系 / B 站直链，见 `sources/site/playPageResolver.ts` 头部那条真实 m3u8 样例）
 * 与 `q-signature` 都是拿到即可访问资源的串，日志侧的 `CREDENTIAL_KEY` 早就把它们算成凭据了，
 * 备份侧不算就是同一份内容「日志里打码、备份里原样出门」。
 *
 * 刻意仍未收 `key` / `ak` / `sk` / `e` / `t`：`?key=` 在网盘与站点里既可能是凭据也可能是内容标识，
 * 单字母键是有效期与时间戳，剔了只会让恢复出来的源必然取不到图，换不来安全。
 */
export const SENSITIVE_META_KEY =
  /authorization|cookie|token|api[-_]?key|secret|password|passwd|(?:^|[^0-9a-zA-Z])(?:sign|signature|sig|msign|qsign|auth[-_]?key|access[-_]?key|accesskey)(?:[^0-9a-zA-Z]|$)/i;

/** 请求头 map：命中凭据名的条目整条丢弃（不写空值占位，占位本身会误导排障） */
export function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (SENSITIVE_META_KEY.test(key)) continue;
    out[key] = value;
  }
  return out;
}

/** 源 / 订阅的扩展位：网盘源常在顶层塞 `cookie`、`token`，同样按键名剔除 */
export function redactExt(ext: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!ext) return null;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(ext)) {
    if (SENSITIVE_META_KEY.test(key)) continue;
    out[key] = value;
  }
  return out;
}

/**
 * 删除 URL 查询串里的凭据参数（备份用）。
 *
 * 与 `@/shared/url` 的 `redactUrl` 是两个动作：那条**打值留键**给日志看，这条**删参数**给备份存——
 * 备份要被重新导入使用，留 `token=***` 只会让恢复出来的源必然 401，不如让调用方显式补。
 * 非绝对 URL（相对路径 / 自定义 scheme）原样返回。
 */
export function stripSensitiveQuery(raw: string): string {
  try {
    const url = new URL(raw);
    let changed = false;
    for (const key of [...url.searchParams.keys()]) {
      if (SENSITIVE_META_KEY.test(key)) {
        url.searchParams.delete(key);
        changed = true;
      }
    }
    return changed ? url.toString() : raw;
  } catch {
    return raw;
  }
}

/* ------------------------------------------------------------------ *
 * 文本级：日志 / 上游提示用的「只打值、留键名」
 * ------------------------------------------------------------------ */

/** 带方案名的键：值区第一个词可能是 `Bearer`/`Basic`，真令牌在它后面 */
const AUTH_KEY = /\b(authorization|proxy-authorization)\b(\s*[:=]\s*)(bearer|basic)?(\s*)["']?[^\s"',;&}\\]+/gi;

/** 没带键名、方案名与长令牌同时出现（curl 回显、原始请求行） */
const BARE_SCHEME_TOKEN = /\b(bearer|basic)\s+[A-Za-z0-9._+/=\-]{8,}/gi;

/**
 * 具名凭据与身份键（`cookie` 不在内，由值区规则逐对处理）。
 * 值下限 6 位：否则 `t=1`、`code=0` 这类短参数会被打成一片星号。
 *
 * A7③ 补齐了原生名单里 JS 侧缺的锚点（`__pus` 一系、夸克的 `X-Ku-*`、`pwd_id` 等），
 * 因为日志页复制走的就是这条链路，缺一个键名就等于那个键的值原样进剪贴板。
 * 刻意仍未移植 `mac` / `contact` / `_up_\w+`：前两个在 UA 与人话文案里易误伤，
 * 第三个依赖键序，而这三类在原生侧已被 `LogRedactor` 兜住（导出文件是它写的）。
 */
const CREDENTIAL_KEY = new RegExp(
  '\\b(auth|token|access_token|refresh_token|id_token|open_token|opentoken|ptoken|jwt'
    + '|api_?key|apikey|app_?key|secret|secret_key|app_?secret|client_secret|sign|msign|qsign|signature|tmp_key|temp_key'
    + '|pwd|password|passwd|pwd_id|session|sessionid|session_id|jsessionid|phpsessid|asp\\.net_sessionid|wssecret|wssession'
    + '|__pus|__puus|__kp|__up__cf|x-ku-\\w+|x-kuacc-\\w+'
    + '|device_id|android_id|oaid|imei|idfa|uid|user_id|userid|unionid|open_id|openid|nickname|nick_name|screen_name'
    + '|mobile|phone|share_id|shareid|surl|fid)\\b(\\s*[:=]\\s*)["\']?([^"\';&,\\s}\\]]{6,})',
  'gi',
);

/** cookie 属性名：值留着才能判断域与有效期，不算凭据 */
const COOKIE_ATTRS = new Set([
  'path', 'domain', 'expires', 'max-age', 'httponly', 'secure', 'samesite',
  'version', 'comment', 'partitioned',
]);

/** cookie 头定位：`Cookie:` / `Set-Cookie=` / `"cookie":"` 之后的值区起点 */
const COOKIE_HEAD = /\b(?:set-)?cookie["']?\s*[:=]\s*["']?/i;

/** 值区里的一个 `名=值` */
const COOKIE_PAIR = /([A-Za-z0-9_.\-]{1,64})=([^;,)}\]'"\\]*)/g;

/** `Cookie: <没有 名=值 结构的长串>`：整段就是凭据，直接盖掉 */
const BARE_COOKIE = /^[0-9A-Za-z._+/=-]{8,}$/;

/**
 * 没命中键名、但值明显是会话材料的形态（`server_session_4e4bb913=976a898f…`、32 位 hex 签名）。
 * 只认「纯 hex ≥24」与「纯字母数字 ≥30」，不用 `=:` 通配：否则 `path=/storage/…`
 * 这类还有诊断价值的定位串会一起被盖掉。口径与原生 `OPAQUE_VALUE` 一致。
 */
const OPAQUE_PAIR = /\b([a-z0-9_.\-]{3,64})=([0-9a-f]{24,64}|[0-9a-z]{30,})\b/gi;

/** 诊断字段：值是哈希/长度/状态，脱敏它们只会让日志失去用处（原生 `DIAGNOSTIC_KEYS` 同表） */
const DIAGNOSTIC_KEYS = new Set([
  'md5', 'md5sum', 'sha1', 'sha256', 'hash', 'etag', 'size', 'bytes', 'length',
  'duration', 'ts', 'timestamp', 'time', 'start', 'end', 'version', 'code',
  'status', 'http_status', 'port', 'count', 'index', 'page', 'seq', 'attempt',
  'retry', 'timeout', 'budget', 'limit', 'width', 'height', 'bitrate', 'level',
  'expected', 'actual', 'want', 'got', 'prev', 'old', 'new',
]);

/** 出现这些片段才值得跑完整规则集，避免每行都白扫一遍（原生 `HINTS` 同表） */
const HINTS = [
  'token', 'cookie', 'authoriz', 'passw', 'pwd', 'secret', 'sign', 'api_', 'apikey',
  '_up_', '__pus', '__puus', 'bearer', 'basic', 'nick', 'mobile', 'phone', 'openid',
  'unionid', 'user_id', 'session', 'imei', 'oaid', 'android_id', 'device_id', 'fid=',
];

function hasHint(text: string): boolean {
  const lower = text.toLowerCase();
  return HINTS.some((hint) => lower.includes(hint));
}

/** 到下一个分隔符为止（不含）；`,` 之后就是响应头的下一项 */
function segmentEnd(text: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    if (',;}])\'"\\'.includes(text[i]) || text[i] === '\n' || text[i] === '\r') return i;
  }
  return text.length;
}

/** 这一段还像 cookie 吗（`名=值` 或纯属性名） */
function isCookieSegment(raw: string): boolean {
  const seg = raw.trim();
  if (seg.startsWith('[')) return isCookieSegment(seg.slice(1));
  if (seg.length === 0) return false;
  const eq = seg.indexOf('=');
  if (eq < 0) return COOKIE_ATTRS.has(seg.toLowerCase());
  return /^[A-Za-z0-9_.\-]{1,64}$/.test(seg.slice(0, eq));
}

/** cookie 值区右边界：`;` 之后仍是 cookie 段就继续，遇 `,` 引号 括号 换行即止 */
function cookieRunEnd(text: string, from: number): number {
  let pos = from;
  for (;;) {
    const stop = segmentEnd(text, pos);
    if (!isCookieSegment(text.slice(pos, stop))) return pos;
    if (stop >= text.length || text[stop] !== ';') return stop;
    let next = stop + 1;
    while (next < text.length && text[next] === ' ') next++;
    if (next >= text.length) return stop;
    pos = next;
  }
}

/** 值区内逐个 `名=值` 打码，属性名（path / Max-Age 等）原样保留 */
function maskCookieRun(run: string): string {
  return run.replace(COOKIE_PAIR, (match, name: string) =>
    COOKIE_ATTRS.has(name.toLowerCase()) ? match : `${name}=***`,
  );
}

/** 所有 cookie 头之后的值区逐个打码 */
function maskCookieRuns(text: string): string {
  let out = '';
  let rest = text;
  for (;;) {
    const head = COOKIE_HEAD.exec(rest);
    if (!head || head.index === undefined) break;
    const from = head.index + head[0].length;
    const to = cookieRunEnd(rest, from);
    out += rest.slice(0, from);
    if (to > from) {
      out += maskCookieRun(rest.slice(from, to));
      rest = rest.slice(to);
      continue;
    }
    // 没有 cookie 结构可留：值区起点到第一个分隔符之间若是长串，整段打掉（裸令牌形态）
    const stop = segmentEnd(rest, from);
    const seg = rest.slice(from, stop).trim();
    out += BARE_COOKIE.test(seg) ? '***' : seg;
    rest = rest.slice(stop);
  }
  out += rest;
  return out;
}

/** 未命中键名的长值：诊断字段豁免，其余按 `键=***` 打码 */
function maskOpaque(text: string): string {
  return text.replace(OPAQUE_PAIR, (match, key: string) =>
    DIAGNOSTIC_KEYS.has(key.toLowerCase()) ? match : `${key}=***`,
  );
}

/**
 * 日志 / 上游提示文本脱敏：可含多行，逐行跑规则后原样拼回；重复调用结果不变（幂等）。
 *
 * 这是「文本离开应用前的最后一道」。原生文件在写入与导出两处已由 `LogRedactor` 处理，
 * 但这两个入口够不到 JS 侧：① 日志页复制读的是 `readTail` 落盘原文，旧版本写的文件里
 * 还有未脱敏历史行；② Web 分支的日志缓冲只经过 `redactUrl`，管不了 `Cookie: __pus=…`
 * 这种头部写法。**cookie 值区必须先于具名键处理**：否则 `Cookie: __pus=x; __puus=y`
 * 会被通用键值规则当成一个值整段吞掉，后半串反而漏码。
 *
 * 逐行处理不是风格问题：`redactUrl` 的具名参数值区是 `[^&#]*`，会把换行一起吃掉——
 * 一条 URL 落在多行文本（崩溃栈、`parseLogText` 归并的续行）中间时，整段后续内容
 * 会被替换成一个 `***`。原生侧因为 `RedactingWriter` 按行喂 `redact()` 没这问题，
 * 这里按行同样处理才算真的同口径。
 */
export function redactLogText(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  return raw.includes('\n') ? raw.split('\n').map(redactLine).join('\n') : redactLine(raw);
}

function redactLine(line: string): string {
  if (line.length === 0) return line;
  // 与原生同一句廉价短路：既没有 `=` 也没有 `:` 的行不可能有键值形态
  if (!line.includes('=') && !line.includes(':')) return line;
  let masked = line;
  if (hasHint(line)) {
    masked = masked.replace(AUTH_KEY, (_m, name: string, sep: string, scheme?: string, sp?: string) =>
      `${name}${sep}${scheme ?? ''}${sp ?? ''}***`,
    );
    masked = maskCookieRuns(masked);
    masked = masked.replace(BARE_SCHEME_TOKEN, '$1 ***');
    masked = masked.replace(CREDENTIAL_KEY, (_m, name: string, sep: string) => `${name}${sep}***`);
  }
  return maskOpaque(redactUrl(masked));
}

/**
 * A4：这段文本里有多少处会被上面的口径打码（0 表示没有凭据形态）。
 *
 * 存在的理由是把「备份可能带出 cookie」这句没法核对的话变成一个可对账的数字：备份按键名剔除
 * （`redactExt` / `redactHeaders`）够不到 `ext.initExt` 这种 JSON **字符串内部**的 `"cookie":"…"`，
 * 而那段字符串是原样下发给爬虫的载荷，重写它的键序或格式会打挂爬虫初始化，风险大于清洗收益
 * （见 `backupService.redactSource` 的已知边界）。既然清不掉，就在界面上说清楚有几处。
 *
 * 刻意复用 `redactLogText` 而不是另抄一份名单：A7③ 刚把四套名单收成一套，这里再造一份
 * 就等于回到「日志里算凭据、备份里不算」。凡日志侧会打码的，备份侧就计入提示。
 */
export function countRedactedSpans(text: string): number {
  if (!text) return 0;
  const masked = redactLogText(text);
  if (masked === text) return 0;
  const stars = (s: string): number => s.split('***').length - 1;
  // 原文自带 `***`（比如被截断的文案）时按差值算，差值为 0 也至少算一处——已经变了就说明有命中
  return Math.max(1, stars(masked) - stars(text));
}
