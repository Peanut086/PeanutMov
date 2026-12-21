/**
 * 凭据键名名单的唯一出处（「脱敏第五套」收口，2026-12-21）
 *
 * A7③（12-01）把当时散着的四套名单收成 `@/shared/redact` 一份，剩下的第五套写在
 * `url.ts` 的行内正则与 `logger.ts` 的对象键判断里（`logBus.ts` 当时已改指共享名单，
 * 但与 `logger` 仍差一个 `pwd`），当时的理由是两个文件都标着
 * 「SCF 冻结、PKG-B 只读」。那条约束来自《开发任务拆分》里两包并行的分工（避免两包同时
 * 改同一文件），不是技术限制；它留到今天的实际代价是同一个事实有两套说法：同一条
 * `?cookie=` 在日志文本里算凭据、在 URL 参数表里不算，`{ sign: '…' }` 这种结构化字段
 * 从 `logger` 原样出门，而 `Cookie: sign=…` 写成一行就被盖住了。
 *
 * 名单分三份，**刻意不等**，因为动作不同，合并成一条会同时造成漏码和误杀：
 * - `SENSITIVE_META_KEY`：按键名命中 → 备份里整项丢弃；
 * - `isSensitiveObjectKey`：日志对象键，= 上一条再并 `pwd`（`logger` 的旧口径里有它，
 *   备份侧不收是因为网盘源常把 `pwd` 当内容标识，删了会让恢复出来的源少一格必要参数）；
 * - `URL_SECRET_PARAM`：URL 里精确名命中 → **无条件**打值（`?key=`、`?pw=` 这类短名
 *   不参与形状判定，宁可多盖一档）。
 *
 * 形状门控的那两条（`SHORT_SIGNED_PARAM` / `NAMED_SECRET_PARAM`）仍留在 `url.ts`：
 * 它们要连着值一起判，只有 URL 这一侧用得着，搬来这里只会让名单看着像一份却行为不同。
 *
 * 本文件只放名单与它们的判定，不 import 任何东西，好让 `url.ts`、`logger.ts`、`redact.ts`
 * 都能单向依赖（`redact.ts` 本来就 import `url.ts` 的 `redactUrl`，名单若住在 `redact.ts`
 * 里就会成环）。
 */

/**
 * 凭据类 header / query 参数名（结构级脱敏时命中即处理整项）。
 *
 * 两组口径不同，不是历史遗留：
 * - 前半**无边界**（`token` 命中 `accessToken`）——A4 立名单时的六类键名一直这么认的，
 *   加边界会把驼峰连写的 `accessToken` / `XCookie` 这类放出去，是回归；
 * - 后半**带分隔符边界**（`sign` 必须自成一段）——签名类键名都是短词，无边界会把
 *   `design`、`assigned`、`signal`、`signature-algorithm` 之外的正常配置键一起误杀。
 *
 * 收进来的理由是备份侧此前只认「凭据本身」，不认「凭据的签名」：`auth_key=`（阿里系防盗链）、
 * `sign=`（腾讯系 / B 站直链，见 `sources/site/playPageResolver.ts` 头部那条真实 m3u8 样例）
 * 与 `q-signature` 都是拿到即可访问资源的串，日志侧的
 * `CREDENTIAL_KEY` 早就把它们算成凭据了，备份侧不算就是同一份内容「日志里打码、备份里原样出门」。
 *
 * 刻意仍未收 `key` / `ak` / `sk` / `e` / `t`：`?key=` 在网盘与站点里既可能是凭据也可能是内容标识，
 * 单字母键是有效期与时间戳，剔了只会让恢复出来的源必然取不到图，换不来安全。
 * （URL 那一侧对 `key` 的例外处理见 `URL_SECRET_PARAM`：那里是打值不是删项。）
 */
export const SENSITIVE_META_KEY =
  /authorization|cookie|token|api[-_]?key|secret|password|passwd|(?:^|[^0-9a-zA-Z])(?:sign|signature|sig|msign|qsign|auth[-_]?key|access[-_]?key|accesskey)(?:[^0-9a-zA-Z]|$)/i;

/**
 * URL 查询参数里的精确凭据名：命中即无条件打值，不看值像不像签名。
 *
 * 这份表原本是 `url.redactUrl` 的行内名单（技术方案 13 章），本次照搬进共享模块，另补上
 * `SENSITIVE_META_KEY` 早已认作凭据、这里却漏掉的 `authorization` / `passwd` / `cookie` /
 * `secret`——这几条是刻意收紧。少了它们，`?cookie=` 这类连形状门控那条都够不到（门控认的语素是
 * `token|secret|signature|sign|auth|pass|pwd|key`，`cookie` 不在内），整串参数原样出门。
 *
 * 反过来，`signature` 与 `sig` 不进本表：它们交给形状门控，因为 `?signature=1` 在采集站里是
 * 普通序号（`tests/unit/url.spec.ts` 的「名 + 形」双重判定用例钉着这条）。
 *
 * `key` 与 `pw` 是本表独有的宽判：精确名 `?key=` 在采集站里多是站点口令或内容标识，
 * 打值不影响定位；`?pw=` 是少数源的密码字段缩写。两者都不进 `SENSITIVE_META_KEY`，
 * 因为备份侧是按键名**删项**，宽到这两个只会让恢复出来的源必然取不到内容。
 */
export const URL_SECRET_PARAM =
  /([?&](?:token|api_?key|apikey|password|passwd|pwd|pw|auth|authorization|cookie|secret|sign|key)=)[^&#]*/gi;

/**
 * 日志对象键：命中即整值替换为 `***`（键名保留，否则排障时不知道被挡的是哪一格）。
 *
 * `logger.sanitize` 与 `logBus.serialize` 此前一处用自己的行内正则、一处直接用结构级名单，
 * 差集正是 `pwd`——`{ pwd: 'x' }` 在 console 里被打码、在日志页那一份里原样出门。
 * `sign` / `secret` 一族反过来：结构级名单认，`logger` 旧名单不认，所以
 * `{ sign: 'DEADBEEF' }` 曾经是能直接抄走的明文。两个方向都收在这一个判定里。
 */
export function isSensitiveObjectKey(key: string): boolean {
  return /pwd/i.test(key) || SENSITIVE_META_KEY.test(key);
}
