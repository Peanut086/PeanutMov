import type { Plugin } from 'vite';

/**
 * B7②：CSP 第一阶段策略。
 *
 * 口径来自对全仓的实际用量清点（不是照抄通用模板）：
 * - `script-src 'self'`：`src/` 与运行时依赖里没有一处 `eval` / `new Function` / 内联脚本，
 *   `brotli@2.1.0` 是纯 JS（无 WebAssembly），Vue 走 runtime-only，因此不需要 `'unsafe-eval'`
 *   也不需要 `'unsafe-inline'`——这正是本项真正想拿到的那条防线（源返回的 HTML 里注入脚本）。
 * - `http:` / `https:` 出现在 img / media / connect：用户自建源与海报本来就是任意域名，
 *   这三条放开是有意的，收紧它们等于砍功能。
 * - 不放 `upgrade-insecure-requests`：大量 CMS 只有 http，自动升级会直接把源打死。
 * - 不含 `frame-ancestors` / `sandbox` / `report-uri`：按 CSP3 这三条在 `<meta>` 里会被忽略，
 *   将来若改成响应头再补。
 */
export const CSP_DIRECTIVES: Array<[string, string]> = [
  ['default-src', "'self'"],
  ['script-src', "'self'"],
  ['style-src', "'self' 'unsafe-inline'"],
  ['img-src', "'self' data: blob: http: https:"],
  ['media-src', "'self' data: blob: http: https:"],
  ['connect-src', "'self' data: blob: http: https: ws: wss:"],
  ['worker-src', "'self' blob:"],
  ['font-src', "'self' data:"],
  ['manifest-src', "'self'"],
  ['object-src', "'none'"],
  ['base-uri', "'self'"],
  ['form-action', "'self'"],
];

export const CSP_META_CONTENT = CSP_DIRECTIVES.map(([k, v]) => `${k} ${v}`).join('; ');

/** 一键回退开关：出问题时用 `VITE_CSP=off` 重新构建，不必回滚代码 */
export const CSP_OFF_ENV = 'VITE_CSP';

/**
 * 把策略作为 `<meta http-equiv>` 注入 head 最前（必须早于任何被管资源）。
 * 开发服务器同样注入，违规在本地就能被 logBus 抓到。
 */
export function cspHtmlPlugin(env: Record<string, string | undefined> = process.env): Plugin {
  return {
    name: 'peanutmov:csp',
    transformIndexHtml: () => {
      if (env[CSP_OFF_ENV] === 'off') return [];
      return [
        {
          tag: 'meta',
          attrs: { 'http-equiv': 'Content-Security-Policy', content: CSP_META_CONTENT },
          injectTo: 'head-prepend',
        },
      ];
    },
  };
}
