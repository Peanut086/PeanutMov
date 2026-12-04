// 首帧前同步主题，避免启动遮罩与落地主题异色闪白（键与 useTheme 一致）。
// 走外链而不是 <script> 内联：B7② 的 CSP 里 script-src 只有 'self'，内联脚本会被自己拦掉。
(function () {
  try {
    var m = localStorage.getItem('peanutmov:theme');
    var dark = m === 'dark' || (m !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
  } catch (e) {
    /* 隐私模式等 localStorage 不可用时保留默认 dark */
  }
})();
