/**
 * 真机「重复切集」资源观察探针（PL-04 批次 F 的验收口）
 *
 * 自动化测试能证明「释放函数被调用」，证不了「释放之后进程真的回落」。本探针补的是后半段：
 * 在同一部多集作品里连续切集 N 次（默认 100），每轮记录四类外部可见的账：
 *
 * 1. **DOM 节点**：`<video>` / `<audio>` / 播放器宿主的数量——引擎销毁不彻底会线性增长；
 * 2. **Blob URL 计数**：CDP `Memory.getBrowserCounters` 的 `BlobURL`（字幕/本地句柄泄漏的直接读数）；
 * 3. **JS 堆**：`performance.memory.usedJSHeapSize`（Chromium 在场才有；只作趋势，不当绝对值）；
 * 4. **进程侧**：`dumpsys meminfo` 的 Total PSS 与 `View`/`WebView` 计数，外加 `/proc/<pid>/fd`
 *    句柄数——原生引擎（ExoPlayer）漏 release 时，这一栏比 JS 堆先涨。
 *
 * 用法（必须连真机，本仓库的开发环境跑不了，属交付前手测口）：
 *   adb shell am start -n com.qoder.cinema/.MainActivity
 *   node scripts/device-memory-switch-probe.cjs                 # 自动挑一部集数够多的作品
 *   ROUNDS=50 MEDIA_ID=demo:m1 node scripts/device-memory-switch-probe.cjs
 *   KEEP_OPEN=1 ...                                              # 结束后保留 WebView 便于接着手动看
 *
 * 输出：docs/05-测试报告/evidence/real-device-<date>/memory-switch-<ts>.json
 * 判定口径写在 `verdict()`：末段中位相对首段中位的增长超过阈值即 FAIL（阈值见常量注释）。
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const PKG = process.env.PKG || 'com.qoder.cinema';
const PORT = Number(process.env.WV_PORT || 9333);
const ROUNDS = Number(process.env.ROUNDS || 100);
/** 每轮切集后留给引擎销毁/回收的时间。太短会把「还没回收」误读成「回收不掉」 */
const SETTLE_MS = Number(process.env.SETTLE_MS || 1200);
const OUT_DIR =
  process.env.OUT_DIR ||
  path.join('docs', '05-测试报告', 'evidence', `real-device-${new Date().toISOString().slice(0, 10)}`);

/** 判定阈值：按「末段中位 / 首段中位」算，允许的正常抖动都在此内 */
const LIMITS = {
  videoNodes: 0,      // 视频节点数不许增长（切集前后都该是同一批）
  blobUrlGrowth: 4,   // 允许少量在飞字幕，但不许随轮次线性累积
  pssGrowthRatio: 1.25,
  pssGrowthKB: 60 * 1024,
  fdGrowth: 24,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function adb(args) {
  try {
    return execFileSync('adb', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch (e) {
    if (e.status === 1) return '';
    throw new Error(`adb ${args.join(' ')} 失败：${e.message}`);
  }
}

function devicePid() {
  const out = adb(['shell', 'pidof', PKG]);
  if (!out) throw new Error(`App 未运行：adb shell am start -n ${PKG}/.MainActivity`);
  return out.split(/\s+/)[0];
}

function ensureForward(pid) {
  adb(['forward', '--remove-all']);
  adb(['forward', `tcp:${PORT}`, `localabstract:webview_devtools_remote_${pid}`]);
}

/** dumpsys meminfo：Total PSS(KB) 与几类对象计数（Views/WebView/Asset） */
function nativeMemory() {
  const text = adb(['shell', 'dumpsys', 'meminfo', PKG]);
  const total = /^\s*TOTAL\s+(\d+)/m.exec(text);
  const views = /Views:\s*(\d+)/.exec(text);
  const webviews = /WebView:\s*(\d+)/.exec(text);
  const asset = /^\s*Asset\s+(\d+)/m.exec(text);
  return {
    totalPssKb: total ? Number(total[1]) : null,
    views: views ? Number(views[1]) : null,
    webviews: webviews ? Number(webviews[1]) : null,
    assetKb: asset ? Number(asset[1]) : null,
  };
}

function fdCount(pid) {
  const out = adb(['shell', `run-as ${PKG} ls /proc/${pid}/fd 2>/dev/null | wc -l`]);
  if (out) return Number(out.split(/\s+/).pop());
  // 非 debuggable 包进不去 run-as：退回 shell 可见的句柄计数（可能为空，交由 verdict 忽略）
  const fallback = adb(['shell', `ls /proc/${pid}/fd 2>/dev/null | wc -l`]);
  return fallback ? Number(fallback.split(/\s+/).pop()) : null;
}

async function connect() {
  const pid = devicePid();
  ensureForward(pid);
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const page = list.find((p) => p.type === 'page' && p.url.includes('localhost'));
  if (!page) throw new Error('未找到 WebView 页面，确认设备上的 App 已启动且是 debuggable 构建');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', rej, { once: true });
  });
  let seq = 0;
  const pending = new Map();
  ws.addEventListener('message', (e) => {
    const msg = JSON.parse(e.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  });
  const send = (method, params = {}, timeoutMs = 20000) =>
    new Promise((res, rej) => {
      if (ws.readyState !== 1) return rej(new Error('CDP_DISCONNECTED'));
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        rej(new Error(`CDP_TIMEOUT: ${method}`));
      }, timeoutMs);
      pending.set(id, (m) => {
        clearTimeout(timer);
        res(m);
      });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const ev = async (expression) => {
    const r = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      allowUnsafeEvalBlockedByCSP: true,
    });
    if (r.error) throw new Error('CDP_ERR: ' + r.error.message);
    if (r.result && r.result.exceptionDetails) {
      const d = r.result.exceptionDetails;
      throw new Error('PAGE_EXC: ' + ((d.exception && d.exception.description) || d.text));
    }
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  await send('Runtime.enable');
  await send('Page.enable');
  return { ws, pid, ev, send };
}

/** 页面侧一次采样：DOM 节点 + JS 堆 + CDP 的 BlobURL 计数 */
async function samplePage(cdp) {
  const dom = await cdp.ev(
    `JSON.stringify({
      video: document.querySelectorAll('video').length,
      audio: document.querySelectorAll('audio').length,
      playerHost: document.querySelectorAll('.player-video-host, .video-host, [data-player-host]').length,
      heapUsedMB: performance && performance.memory ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) : null,
      route: (document.querySelector('#app').__vue_app__.config.globalProperties.$route || {}).fullPath,
    })`,
  );
  let blobUrl = null;
  try {
    const counters = (await cdp.send('Memory.getBrowserCounters')).result;
    const hit = (counters && counters.counters || []).find((c) => c.name === 'BlobURL');
    blobUrl = hit ? hit.count : null;
  } catch {
    // 老 WebView 不支持该域：留 null，verdict 会跳过这一栏
  }
  return { ...JSON.parse(dom), blobUrl };
}

function median(values) {
  const xs = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (xs.length === 0) return null;
  const mid = Math.floor(xs.length / 2);
  return xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2;
}

function verdict(rounds) {
  const head = rounds.slice(0, 10);
  const tail = rounds.slice(-10);
  const notes = [];
  const fail = (msg) => notes.push(msg);

  const videoHead = median(head.map((r) => r.page.video));
  const videoTail = median(tail.map((r) => r.page.video));
  if (videoHead != null && videoTail - videoHead > LIMITS.videoNodes) {
    fail(`<video> 节点随切集增长：${videoHead} → ${videoTail}`);
  }
  const blobHead = median(head.map((r) => r.page.blobUrl));
  const blobTail = median(tail.map((r) => r.page.blobUrl));
  if (blobHead != null && blobTail != null && blobTail - blobHead > LIMITS.blobUrlGrowth) {
    fail(`BlobURL 计数随切集累积：${blobHead} → ${blobTail}`);
  }
  const pssHead = median(head.map((r) => r.native.totalPssKb));
  const pssTail = median(tail.map((r) => r.native.totalPssKb));
  if (pssHead && pssTail) {
    if (pssTail / pssHead > LIMITS.pssGrowthRatio && pssTail - pssHead > LIMITS.pssGrowthKB) {
      fail(`Total PSS 增长超阈：${pssHead}KB → ${pssTail}KB（×${(pssTail / pssHead).toFixed(2)}）`);
    }
  }
  const fdHead = median(head.map((r) => r.fd));
  const fdTail = median(tail.map((r) => r.fd));
  if (fdHead != null && fdTail != null && fdTail - fdHead > LIMITS.fdGrowth) {
    fail(`进程 fd 句柄增长：${fdHead} → ${fdTail}`);
  }
  const viewHead = median(head.map((r) => r.native.views));
  const viewTail = median(tail.map((r) => r.native.views));
  if (viewHead != null && viewTail != null && viewTail - viewHead > 400) {
    fail(`View 计数增长：${viewHead} → ${viewTail}`);
  }
  return { pass: notes.length === 0, notes };
}

async function main() {
  const cdp = await connect();
  // 选片：显式 MEDIA_ID 优先，否则挑「集数最多」的那部（切集要的是同一作品的不同集）
  const plan = await cdp.ev(
    `(() => {
      const app = document.querySelector('#app').__vue_app__;
      const router = app.config.globalProperties.$router;
      const pinia = app.config.globalProperties.$pinia;
      const lib = pinia._s.get('library');
      const wanted = ${JSON.stringify(process.env.MEDIA_ID || '')};
      const pool = (lib && lib.items ? lib.items : []).filter((i) => (i.episodes || []).length >= 3);
      const pick = wanted ? pool.find((i) => i.id === wanted) : pool.sort((a, b) => b.episodes.length - a.episodes.length)[0];
      if (!pick) return JSON.stringify({ error: '没有可用的多集作品：先入库一个订阅源或改用 MEDIA_ID' });
      window.__PROBE = { router, ids: pick.episodes.map((e) => e.id), mediaId: pick.id };
      return JSON.stringify({ mediaId: pick.id, title: pick.title, episodes: window.__PROBE.ids.length });
    })()`,
  );
  const target = JSON.parse(plan);
  if (target.error) throw new Error(target.error);

  await cdp.ev(
    `window.__PROBE.router.push({ name: 'player', params: { mediaId: window.__PROBE.mediaId } }).then(() => 'ok')`,
  );
  await sleep(6000); // 首次起播

  const rounds = [];
  for (let i = 0; i < ROUNDS; i += 1) {
    const ids = await cdp.ev('JSON.stringify(window.__PROBE.ids)');
    const list = JSON.parse(ids);
    const episodeId = list[(i + 1) % list.length];
    await cdp.ev(
      `window.__PROBE.router.replace({ name: 'player', params: { mediaId: window.__PROBE.mediaId, episodeId: ${JSON.stringify(episodeId)} } }).then(() => 'ok')`,
    );
    await sleep(SETTLE_MS);
    const page = await samplePage(cdp);
    const native = nativeMemory();
    const fd = fdCount(cdp.pid);
    rounds.push({ round: i + 1, episodeId, page, native, fd });
    console.log(
      `#${String(i + 1).padStart(3)} video=${page.video} blob=${page.blobUrl} heap=${page.heapUsedMB}MB ` +
        `pss=${native.totalPssKb}KB views=${native.views} fd=${fd}`,
    );
  }

  const result = {
    startedAt: new Date().toISOString(),
    pkg: PKG,
    pid: cdp.pid,
    target,
    limits: LIMITS,
    rounds,
    summary: {
      rounds: rounds.length,
      medianHeapMB: median(rounds.map((r) => r.page.heapUsedMB)),
      medianPssKb: median(rounds.map((r) => r.native.totalPssKb)),
      verdict: verdict(rounds),
    },
  };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const file = path.join(OUT_DIR, `memory-switch-${Date.now()}.json`);
  fs.writeFileSync(file, JSON.stringify(result, null, 2));
  console.log('\n产物：' + file);
  console.log('判定：' + JSON.stringify(result.summary.verdict, null, 2));
  if (!process.env.KEEP_OPEN) cdp.ws.close();
  process.exit(result.summary.verdict.pass ? 0 : 1);
}

main().catch((e) => {
  console.error('探针失败：' + e.message);
  console.error('（本脚本需要连着真机跑：adb devices 有设备、App 已启动、装的是 debuggable 包）');
  process.exit(2);
});
