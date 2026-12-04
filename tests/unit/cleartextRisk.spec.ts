/**
 * B7③：源地址的明文流量分级 + 平台侧清单的可表达性
 *
 * 计划原文「`network_security_config` 明文只放行回环与私有网段」在 Android 上写不出来
 * （主机匹配只支持精确名与前导 `*.`，没有 CIDR / IP 通配），所以网段判定落在
 * `src/shared/cleartextRisk.ts`。这里钉两件事：
 * 1. 分级本身——回环 / RFC 1918 / 链路本地 / CGNAT / 家用域名后缀算「不经公网」，
 *    其余 http 算「明文出公网」，https 与读不出主机的地址一律不提示；
 * 2. 平台文件里不再留死条目（网络号、反向解析域名），且 `base-config` 保持放行明文
 *    ——收成 false 会打死只有 http 的采集站与直播源。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { cleartextRiskOf } from '@/shared/cleartextRisk';

describe('cleartextRiskOf 分级（B7③）', () => {
  it('https 与非 http 协议一律 none：提示只针对明文', () => {
    expect(cleartextRiskOf('https://cms.example.com/api.php/provide/vod')).toBe('none');
    expect(cleartextRiskOf('https://192.168.31.20:8096')).toBe('none');
    expect(cleartextRiskOf('data:text/plain,hello')).toBe('none');
    expect(cleartextRiskOf('blob:https://x/1-2-3')).toBe('none');
  });

  it('回环与模拟器网关是 private（本地代理、Alist 本机部署都在这档）', () => {
    expect(cleartextRiskOf('http://localhost:9978/proxy')).toBe('private');
    expect(cleartextRiskOf('http://127.0.0.1:8080/')).toBe('private');
    expect(cleartextRiskOf('http://10.0.2.2:8802/sub.json')).toBe('private');
    expect(cleartextRiskOf('http://myhost.localhost/api')).toBe('private');
  });

  it('RFC 1918 / 链路本地 / CGNAT 按网段判 private，边界外判 public', () => {
    expect(cleartextRiskOf('http://10.1.2.3:8096')).toBe('private');
    expect(cleartextRiskOf('http://172.16.0.1')).toBe('private');
    expect(cleartextRiskOf('http://172.31.255.254')).toBe('private');
    expect(cleartextRiskOf('http://172.15.0.1')).toBe('public');
    expect(cleartextRiskOf('http://172.32.0.1')).toBe('public');
    expect(cleartextRiskOf('http://192.168.31.20:8096')).toBe('private');
    expect(cleartextRiskOf('http://192.169.1.1')).toBe('public');
    expect(cleartextRiskOf('http://169.254.1.1')).toBe('private');
    expect(cleartextRiskOf('http://100.64.0.1:9321')).toBe('private');
    expect(cleartextRiskOf('http://100.127.255.255')).toBe('private');
    expect(cleartextRiskOf('http://100.128.0.1')).toBe('public');
    expect(cleartextRiskOf('http://0.0.0.0:8080')).toBe('private');
  });

  it('家用域名后缀与单标签名出不了公网，算 private', () => {
    expect(cleartextRiskOf('http://nas:8096/web/index.html')).toBe('private');
    expect(cleartextRiskOf('http://jellyfin.local:8096')).toBe('private');
    expect(cleartextRiskOf('http://home.server.home.arpa')).toBe('private');
  });

  it('IPv6 字面量剥掉方括号后按回环 / ULA / 链路本地判', () => {
    expect(cleartextRiskOf('http://[::1]:8096')).toBe('private');
    expect(cleartextRiskOf('http://[fd00::11:22]:8096')).toBe('private');
    expect(cleartextRiskOf('http://[fe80::1]')).toBe('private');
    expect(cleartextRiskOf('http://[2606:4700:4700::1111]')).toBe('public');
  });

  it('公网域名与公网 IP 是 public，主机名大小写与首尾空白不影响判定', () => {
    expect(cleartextRiskOf('http://cms.example.com/api')).toBe('public');
    expect(cleartextRiskOf('http://8.8.8.8/vod.json')).toBe('public');
    expect(cleartextRiskOf('  http://CMS.Example.COM/api  ')).toBe('public');
  });

  it('读不出主机的地址返回 none：非法地址已有各自的报错面，不叠风险提示', () => {
    expect(cleartextRiskOf('')).toBe('none');
    expect(cleartextRiskOf('   ')).toBe('none');
    expect(cleartextRiskOf('not a url')).toBe('none');
    expect(cleartextRiskOf('/api.php/provide/vod')).toBe('none');
    expect(cleartextRiskOf(null)).toBe('none');
    expect(cleartextRiskOf(undefined)).toBe('none');
    expect(cleartextRiskOf(123 as unknown as string)).toBe('none');
  });
});

describe('network_security_config 的可表达性收口（B7③）', () => {
  const xml = readFileSync(
    join(process.cwd(), 'android/app/src/main/res/xml/network_security_config.xml'),
    'utf8',
  );

  // 注释里正是在陈述「改前哪些条目是死的」，判定只看生效的 XML 主体
  const body = xml.replace(/<!--[\s\S]*?-->/g, '');

  it('域名条目只剩真实可匹配的三种写法，网段地址等死条目已清掉', () => {
    const domains = [...body.matchAll(/<domain\b[^>]*>([^<]+)<\/domain>/g)].map((m) => m[1].trim());
    expect(domains.sort()).toEqual(['10.0.2.2', '127.0.0.1', 'localhost']);
    expect(body).not.toMatch(/192\.168\.|172\.16\.0\.0|in-addr\.arpa/);
  });

  it('base-config 仍放行明文：收成 false 会打死只有 http 的采集站与直播源', () => {
    expect(body).toMatch(/<base-config[^>]*cleartextTrafficPermitted="true"/);
  });

  it('正控制：把网络号写进 domain 确实会被上面的抓法识别成人造死条目', () => {
    const fake = '<domain includeSubdomains="true">192.168.31.0</domain>';
    const domains = [...fake.matchAll(/<domain\b[^>]*>([^<]+)<\/domain>/g)].map((m) => m[1]);
    expect(domains).toEqual(['192.168.31.0']);
    expect(/192\.168\./.test(fake)).toBe(true);
  });
});
