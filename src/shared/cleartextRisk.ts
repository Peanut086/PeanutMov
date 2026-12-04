/**
 * 源地址的明文流量分级（B7③）
 *
 * 计划原文要的是「`network_security_config` 明文只放行回环与私有网段」，这句在
 * Android 上写不出来：清单的主机匹配只支持**精确主机名**与**前导 `*.`**，既不支持
 * CIDR 也不支持 IP 通配，`192.168.0.0` / `192.168.31.0` 这类网段地址是网络号而不是
 * 某台主机，配进去永远匹配不上（改前的文件就是这么写的，整段 `domain-config` 空转）。
 * 而把 `base-config` 收成 false 又会打死所有 http 的采集站与直播源——那是本 App 的
 * 主营业务，不是可以「逐条评估」的边角。
 *
 * 所以分级挪到这一层做（主机是 IP 字面量时才能准确判网段），由源管理页把
 * 「明文出公网」这一档如实告诉用户。纯函数，不碰网络。
 */

/** `none` = 不是 http（或地址读不出主机）；`private` = 回环/私有网段，不经公网；`public` = 明文出公网 */
export type CleartextRisk = 'none' | 'private' | 'public';

/** IPv4 字面量（各段 0–255 由调用处再判，`999.1.1.1` 这种 `new URL` 已经先拒了） */
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** 只在本网生效的特殊用途域名后缀：`.local` 是 mDNS，`.home.arpa` 是 RFC 8375 家用网 */
const PRIVATE_NAME_SUFFIX = ['.localhost', '.local', '.home.arpa'];

function isLocalOrPrivateHost(rawHostname: string): boolean {
  // IPv6 字面量在 URL 里带方括号（`http://[fd00::1]:8096/`），先剥掉再判
  const host = rawHostname.toLowerCase().replace(/^\[(.*)\]$/, '$1');
  if (host.length === 0) return false;
  if (host === 'localhost') return true;
  if (PRIVATE_NAME_SUFFIX.some((s) => host.endsWith(s))) return true;

  // IPv6 字面量不含点，必须先于「单标签名」判定，否则会被当成 `nas` 这类局域网名放行
  if (host.includes(':')) {
    if (host === '::1') return true;
    if (/^f[cd][0-9a-f]{2}:/.test(host)) return true; // ULA fc00::/7
    if (/^fe[89ab][0-9a-f]:/.test(host)) return true; // 链路本地 fe80::/10
    return false;
  }

  // 单标签名（`http://nas:8096`）只能由本机解析器/hosts 给出，出不了公网
  if (!host.includes('.')) return true;

  const v4 = IPV4.exec(host);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    if (a === 0 || a === 127) return true; // 「本机」与回环
    if (a === 10) return true; // RFC 1918 /8
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918 /12
    if (a === 192 && b === 168) return true; // RFC 1918 /16
    if (a === 169 && b === 254) return true; // 链路本地
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT（Tailscale 等自建网常落这段）
    return false;
  }

  return false;
}

/**
 * 判一个源地址是否「明文走公网」。
 * 读不出主机名（非法地址、`data:`、相对路径）一律返回 `none`——
 * 地址非法已有各自的报错面，这里不该再叠一条风险提示烦用户。
 */
export function cleartextRiskOf(baseUrl: string | null | undefined): CleartextRisk {
  if (typeof baseUrl !== 'string') return 'none';
  const trimmed = baseUrl.trim();
  if (trimmed.length === 0) return 'none';
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return 'none';
  }
  if (url.protocol !== 'http:') return 'none';
  return isLocalOrPrivateHost(url.hostname) ? 'private' : 'public';
}
