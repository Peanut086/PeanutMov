/**
 * 真机「重复切集」资源观察探针（PL-04 批次 F 的验收口）
 *
 * 自动化测试能证明「释放函数被调用」，证不了「释放之后进程真的回落」。本探针补的是后半段：
 * 在同一部多集作品里连续切集 N 次（默认 100），每轮记录四类外部可见的账：
 *
 * 1. **DOM 节点**：`<video>` / `<audio>` / 播放器宿主 / 全站元素总数——引擎销毁不彻底会线性增长。
 *    Android 上原生引擎在场时 `<video>` 恒 0（画面是原生 surface），所以总数那一栏必须一起看；
 * 2. **Blob URL 计数**：CDP `Memory.getBrowserCounters` 的 `BlobURL`（字幕/本地句柄泄漏的直接读数）；
 * 3. **JS 堆**：`performance.memory.usedJSHeapSize`（Chromium 在场才有；只作趋势，不当绝对值）；
 * 4. **进程侧**：`dumpsys meminfo` 的 Total PSS 与 `View`/`WebView` 计数，外加 `/proc/<pid>/fd`
 *    句柄数——原生引擎（ExoPlayer）漏 release 时，这一栏比 JS 堆先涨。
 *
 * 用法（必须连真机，本仓库的开发环境跑不了，属交付前手测口）：
 *   adb shell am start -n com.qoder.cinema/.MainActivity
 *   node scripts/device-memory-switch-probe.cjs                 # 自动挑一部集数够多的作品
 *   ROUNDS=50 MEDIA_ID=demo:m1 node scripts/device-memory-switch-probe.cjs
 *   LOCAL=1 node scripts/device-memory-switch-probe.cjs          # 切集固定带回 ?local=1（本地优先链）
 *   KEEP_OPEN=1 ...                                              # 结束后保留 WebView 便于接着手动看
 *
 * 选片顺序：`library.items`（浏览列表里已带 `episodes` 的条目）→ 当前播放页那部作品 →
 * 本会话已有的搜索结果。后两条要 `loadDetail` 补集数：浏览/搜索回来的条目 `episodes` 恒空，
 * 冷启动不进片库列表页时 `items` 直接是 0，只认 `items` 会让探针在真机上无从下手。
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
/**
 * 每轮切集后最多等多久让它起播（轮询到 `playing === true` 就提前走）。
 * 不给这一栏，探针只能按固定 settle 睡觉，采到的常是「还在装载就切走」的空轮——
 * 那不是切集压力，只是 abort 路径的账（12-09 前三批就栽在这里）。
 */
const WAIT_PLAY_MS = Number(process.env.WAIT_PLAY_MS || 20000);
const OUT_DIR =
  process.env.OUT_DIR ||
  path.join('docs', '05-测试报告', 'evidence', `real-device-${new Date().toISOString().slice(0, 10)}`);

/** 判定阈值：按「末段中位 / 首段中位」算，允许的正常抖动都在此内 */
const LIMITS = {
  videoNodes: 0,      // 视频节点数不许增长（切集前后都该是同一批）
  domNodes: 800,      // 全站 DOM 元素总数：Android 走原生引擎时 `<video>` 恒 0，这一栏才看得见残留
  blobUrlGrowth: 4,   // 允许少量在飞字幕，但不许随轮次线性累积
  pssGrowthRatio: 1.25,
  pssGrowthKB: 60 * 1024,
  fdGrowth: 24,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 切集导航时固定带回的 query。`LOCAL=1` 时走「本地优先」那条链（已下载的集就地起播，
 * 没下载的回落在线），用于观察离线文件那批句柄的回收；不带就是把 query 清空。
 * 写成字面量注入：这段是要塞进 `Runtime.evaluate` 的表达式里的，不能是 Node 侧对象。
 */
const QUERY_EXPR = process.env.LOCAL === '1' ? '{ local: "1" }' : '{}';

/** 「此刻是否在播」的页面侧判据：预检与每轮等起播共用，避免两处口径漂移 */
const PLAYING_EXPR =
  `!!(document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('player') || {}).playing`;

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
      nodes: document.getElementsByTagName('*').length,
      playerHost: document.querySelectorAll('.player-video-host, .video-host, [data-player-host]').length,
      heapUsedMB: performance && performance.memory ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) : null,
      engine: (document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('player') || {}).engineKind,
      playing: (document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('player') || {}).playing,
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

function verdict(rounds, ctx = {}) {
  const head = rounds.slice(0, 10);
  const tail = rounds.slice(-10);
  const notes = [];
  const observations = [];
  const fail = (msg) => notes.push(msg);
  /** 只陈述读数、不判红的补充行——判据本身样本不足时用它把实况留在产物里 */
  const observe = (msg) => observations.push(msg);
  if (ctx.processAlive === false) {
    fail(`跑测期间 App 进程已不在（切集把进程跑没了，见 summary.crashSignature）`);
  }

  const videoHead = median(head.map((r) => r.page.video));
  const videoTail = median(tail.map((r) => r.page.video));
  if (videoHead != null && videoTail - videoHead > LIMITS.videoNodes) {
    fail(`<video> 节点随切集增长：${videoHead} → ${videoTail}`);
  }
  // 原生引擎在场时 `<video>` 恒 0，上面那道闸形同虚设——总量这一栏才是真读数
  const domHead = median(head.map((r) => r.page.nodes));
  const domTail = median(tail.map((r) => r.page.nodes));
  if (domHead != null && domTail != null && domTail - domHead > LIMITS.domNodes) {
    fail(`DOM 元素总数随切集增长：${domHead} → ${domTail}`);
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
  /**
   * fd 必须**按起播态分档**比：原生引擎在解码时多占约 55 个句柄（解码器 / ashmem / socket），
   * 混合模式的总体中位数只反映「末段恰好多几轮在播」——12-09 首轮 100 轮真起播就被这条误报过一次
   * （261 → 292.5，而两档各自 20 轮窗口里是平的）。分档看趋势才是泄漏判据。
   * 用 20 轮窗口（比 10 轮的其它判据稳），某档样本 < 8 条则只记录不判红。
   */
  const fdHead20 = rounds.slice(0, 20);
  const fdTail20 = rounds.slice(-20);
  for (const want of [true, false]) {
    const label = want ? '播放态' : '非播放态';
    const of = (rs) => rs.filter((r) => r.page.playing === want).map((r) => r.fd);
    const h = median(of(fdHead20));
    const t = median(of(fdTail20));
    const samples = of(fdHead20).length + of(fdTail20).length;
    observe(`fd ${label}档：${of(fdHead20).length}+${of(fdTail20).length} 样本，首 20 轮中位 ${h} → 末 20 轮中位 ${t}`);
    if (samples < 8 || h == null || t == null) continue;
    if (t - h > LIMITS.fdGrowth) fail(`进程 fd 句柄增长（${label}档）：${h} → ${t}`);
  }
  const viewHead = median(head.map((r) => r.native.views));
  const viewTail = median(tail.map((r) => r.native.views));
  if (viewHead != null && viewTail != null && viewTail - viewHead > 400) {
    fail(`View 计数增长：${viewHead} → ${viewTail}`);
  }
  /**
   * 有效性的前置判据：轮次里必须真的起播过。半途切走（`engine=null` 且 `playing=false`）时
   * 引擎根本没装全，节点/PSS 全平只说明「什么都没发生」，不能当资源压力证据放绿。
   * 看的是每轮「等起播」的结论，不是采样瞬间的 `page.playing`——后者可能被一轮末尾的切走抹掉。
   */
  const played = rounds.filter((r) => r.played).length;
  if (rounds.length >= 10 && played * 2 < rounds.length) {
    fail(`${rounds.length} 轮里只有 ${played} 轮等到起播：多数轮次没起播，本轮读数不构成切集压力证据`);
  }
  return { pass: notes.length === 0, notes, observations };
}

async function main() {
  const cdp = await connect();
  // 选片：显式 MEDIA_ID 优先，否则挑「集数最多」的那部（切集要的是同一作品的不同集）。
  // 冷启动 `library.items` 常是空的（片库列表页没进过），此时退回两条更可靠的路：
  // 当前播放页那部作品、以及本会话已搜到的结果——三处都拿 `loadDetail` 补齐集数，
  // 因为条目上的 `episodes` 只有进过详情才有值，浏览列表里恒为空。
  const plan = await cdp.ev(
    `(async () => {
      const gp = document.querySelector('#app').__vue_app__.config.globalProperties;
      const router = gp.$router;
      const route = gp.$route;
      const lib = gp.$pinia._s.get('library');
      const wanted = ${JSON.stringify(process.env.MEDIA_ID || '')};
      const minEp = 3;
      const fromItems = (lib.items || []).filter((i) => (i.episodes || []).length >= minEp);
      const pick = wanted
        ? fromItems.find((i) => i.id === wanted)
        : [...fromItems].sort((a, b) => b.episodes.length - a.episodes.length)[0];
      if (pick) {
        window.__PROBE = { router, ids: pick.episodes.map((e) => e.id), mediaId: pick.id, query: ${QUERY_EXPR} };
        return JSON.stringify({ mediaId: pick.id, title: pick.title, episodes: window.__PROBE.ids.length, poolFrom: 'library.items' });
      }
      const candidates = wanted
        ? [wanted]
        : [route.name === 'player' ? String(route.params.mediaId || '') : '', ...(lib.searchResultsAll || []).map((i) => i.id)].filter(Boolean);
      for (const mediaId of candidates) {
        if ((lib.items || []).every((i) => i.id !== mediaId)) {
          try { await lib.loadDetail(mediaId); } catch { continue; }
        }
        const eps = (lib.detail && lib.detail.episodes) || [];
        if (eps.length < minEp) continue;
        window.__PROBE = { router, ids: eps.map((e) => e.id), mediaId, query: ${QUERY_EXPR} };
        return JSON.stringify({
          mediaId, title: lib.detail.title || null, episodes: eps.length,
          poolFrom: mediaId === String(route.params.mediaId || '') ? 'route.detail' : 'search.detail',
        });
      }
      return JSON.stringify({ error: '没有可用的多集作品：在 App 里打开一部 ≥3 集的剧集（或给 MEDIA_ID 传一个已入库/可搜到的作品 id）' });
    })()`,
  );
  const target = JSON.parse(plan);
  if (target.error) throw new Error(target.error);

  await cdp.ev(
    `window.__PROBE.router.push({ name: 'player', params: { mediaId: window.__PROBE.mediaId }, query: window.__PROBE.query }).then(() => 'ok')`,
  );
  await sleep(6000); // 首次起播
  // 起播预检：没播起来就跑循环，采到的只是一串「什么都没发生」的平线（半途切走时引擎从未装配）
  let warm = false;
  for (let i = 0; i < 12 && !warm; i += 1) {
    warm = await cdp.ev(PLAYING_EXPR);
    if (!warm) await sleep(5000);
  }
  if (!warm) throw new Error('预检失败：进播放页 60s 内没起播——先确认这部作品当前能播，再跑本探针');

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const stamp = Date.now();
  const file = path.join(OUT_DIR, `memory-switch-${stamp}.json`);
  const jsonl = path.join(OUT_DIR, `memory-switch-${stamp}.jsonl`);
  fs.writeFileSync(jsonl, '');
  const startedAt = new Date().toISOString();

  const rounds = [];
  let aborted = null;
  for (let i = 0; i < ROUNDS; i += 1) {
    try {
      const ids = await cdp.ev('JSON.stringify(window.__PROBE.ids)');
      const list = JSON.parse(ids);
      const episodeId = list[(i + 1) % list.length];
      await cdp.ev(
        `window.__PROBE.router.replace({ name: 'player', params: { mediaId: window.__PROBE.mediaId, episodeId: ${JSON.stringify(episodeId)} }, query: window.__PROBE.query }).then(() => 'ok')`,
      );
      // 等这一轮真的起播再采样。只按固定 settle 睡觉会采到「还在装载就切走」的空轮——
      // 那样整批读数是「半途 abort」的账，不是切集压力（12-09 前三批都栽在这里）。
      const waitStart = Date.now();
      let played = false;
      while (Date.now() - waitStart < WAIT_PLAY_MS) {
        played = await cdp.ev(PLAYING_EXPR);
        if (played) break;
        await sleep(600);
      }
      await sleep(SETTLE_MS);
      const page = await samplePage(cdp);
      const native = nativeMemory();
      const fd = fdCount(cdp.pid);
      const entry = {
        round: i + 1,
        episodeId,
        played,
        waitPlayMs: Date.now() - waitStart,
        page,
        native,
        fd,
      };
      rounds.push(entry);
      // 每轮即时落盘：跑到一半进程没了（切集风暴踩过 PlaybackService 前台期限的坑），
      // 前面那几十轮读数仍然是证据，不必整批作废。
      fs.appendFileSync(jsonl, JSON.stringify(entry) + '\n');
      console.log(
        `#${String(i + 1).padStart(3)} video=${page.video} dom=${page.nodes} eng=${page.engine} play=${page.playing ? 1 : 0} blob=${page.blobUrl} ` +
          `heap=${page.heapUsedMB}MB pss=${native.totalPssKb}KB views=${native.views} fd=${fd}`,
      );
    } catch (e) {
      aborted = { round: i + 1, message: String(e && e.message ? e.message : e), at: new Date().toISOString() };
      console.log(`#${String(i + 1).padStart(3)} 中断：${aborted.message}`);
      break;
    }
  }

  // 进程还在不在：曲线之外的硬读数。中途没了就去 crash 缓冲区取签名
  const alivePid = adb(['shell', 'pidof', PKG]).split(/\s+/)[0] || null;
  const crashTail = alivePid
    ? null
    : (() => {
        try {
          return adb(['shell', 'logcat -d -b crash -t 80']).split('\n').filter((l) => /FATAL|Exception/.test(l)).slice(0, 6);
        } catch {
          return null;
        }
      })();

  const result = {
    startedAt,
    finishedAt: new Date().toISOString(),
    pkg: PKG,
    pid: cdp.pid,
    target,
    limits: LIMITS,
    settings: {
      rounds: ROUNDS,
      settleMs: SETTLE_MS,
      waitPlayMs: WAIT_PLAY_MS,
      local: process.env.LOCAL === '1',
    },
    rounds,
    summary: {
      rounds: rounds.length,
      roundsPlaying: rounds.filter((r) => r.played).length,
      medianHeapMB: median(rounds.map((r) => r.page.heapUsedMB)),
      medianPssKb: median(rounds.map((r) => r.native.totalPssKb)),
      medianNodes: median(rounds.map((r) => r.page.nodes)),
      medianFds: median(rounds.map((r) => r.fd)),
      aborted,
      processAliveAtEnd: alivePid !== null,
      crashSignature: crashTail,
      verdict: verdict(rounds, { aborted, processAlive: alivePid !== null }),
    },
  };
  fs.writeFileSync(file, JSON.stringify(result, null, 2));
  console.log('\n产物：' + file);
  console.log('逐轮：' + jsonl);
  console.log('判定：' + JSON.stringify(result.summary.verdict, null, 2));
  if (!process.env.KEEP_OPEN) cdp.ws.close();
  process.exit(result.summary.verdict.pass && !aborted ? 0 : 1);
}

main().catch((e) => {
  console.error('探针失败：' + e.message);
  console.error('（本脚本需要连着真机跑：adb devices 有设备、App 已启动、装的是 debuggable 包）');
  process.exit(2);
});
