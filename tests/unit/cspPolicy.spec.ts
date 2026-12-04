/**
 * B7②：CSP 策略与注入开关
 *
 * 口径：
 * - 这条 CSP 的价值集中在 `script-src 'self'`（不放开内联、不放开 eval、不放开远端脚本），
 *   其余指令是按全仓实际用量清点的「刻意放开」，改动必须是有意识的；
 * - `<meta>` 下发的策略一旦被写坏，用户侧表现是「图不显示 / 流播不了」而不是报错，
 *   所以这里守卫的是指令集合本身，而不只是拼接格式；
 * - `VITE_CSP=off` 是唯一的一键回退通道，必须和注入点绑在一起验。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { CSP_DIRECTIVES, CSP_META_CONTENT, cspHtmlPlugin } from '../../build/csp';

function directive(name: string): string {
  const hit = CSP_DIRECTIVES.find(([k]) => k === name);
  if (!hit) throw new Error(`缺少指令：${name}`);
  return hit[1];
}

describe('B7② CSP 策略', () => {
  it('script-src 只放行同源：不放内联、不放 eval、不放远端脚本', () => {
    expect(directive('script-src')).toBe("'self'");
    expect(CSP_META_CONTENT).not.toContain('unsafe-eval');
    expect(directive('style-src')).toContain("'unsafe-inline'");
  });

  it('海报 / 流 / 接口三类任意域名是刻意放开的，不能手滑删掉', () => {
    for (const name of ['img-src', 'media-src', 'connect-src']) {
      expect(directive(name)).toContain('http:');
      expect(directive(name)).toContain('https:');
    }
    // 本机代理与 blob 产物走 connect，删掉等于打断下载与取色
    expect(directive('connect-src')).toContain('blob:');
    expect(directive('img-src')).toContain('blob:');
    expect(directive('media-src')).toContain('blob:');
  });

  it('不做 upgrade-insecure-requests：大量 CMS 只有 http，自动升级等于打死源', () => {
    expect(CSP_META_CONTENT.toLowerCase()).not.toContain('upgrade-insecure-requests');
    expect(CSP_META_CONTENT.toLowerCase()).not.toContain('block-all-mixed-content');
  });

  it('不写 meta 会被忽略的指令，免得留下「以为生效」的假安全感', () => {
    for (const ignored of ['frame-ancestors', 'sandbox', 'report-uri', 'require-sri-for']) {
      expect(CSP_META_CONTENT).not.toContain(ignored);
    }
  });

  it('object-src/base-uri/form-action 收死', () => {
    expect(directive('object-src')).toBe("'none'");
    expect(directive('base-uri')).toBe("'self'");
    expect(directive('form-action')).toBe("'self'");
  });

  it('注入点：默认在 head 最前挂上 meta，内容与策略常量一致', () => {
    const plugin = cspHtmlPlugin({});
    const result = plugin.transformIndexHtml;
    expect(typeof result).toBe('function');
    const tags = (result as (html: string) => unknown)('');
    expect(tags).toHaveLength(1);
    const tag = (tags as Array<Record<string, unknown>>)[0]!;
    expect(tag.injectTo).toBe('head-prepend');
    expect((tag.attrs as Record<string, string>)['http-equiv']).toBe('Content-Security-Policy');
    expect((tag.attrs as Record<string, string>).content).toBe(CSP_META_CONTENT);
  });

  it('一键回退：VITE_CSP=off 时一条都不注入', () => {
    const plugin = cspHtmlPlugin({ VITE_CSP: 'off' });
    const tags = (plugin.transformIndexHtml as (html: string) => unknown[])('');
    expect(tags).toEqual([]);
  });

  it('视图接线（源码级守卫）：index.html 不能有内联脚本，否则被自己的 script-src 拦掉', () => {
    const html = readFileSync(join(process.cwd(), 'index.html'), 'utf8');
    const inline = [...html.matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g)].filter(
      (m) => m[1].trim().length > 0,
    );
    expect(inline).toEqual([]);
    expect(html).toContain('<script src="/boot-theme.js"></script>');
    // 外链脚本必须真的存在且仍是那段主题逻辑（键名与 useTheme 对齐）
    const boot = readFileSync(join(process.cwd(), 'public', 'boot-theme.js'), 'utf8');
    expect(boot).toContain("'peanutmov:theme'");
    expect(boot).toContain('data-theme');
  });
});
