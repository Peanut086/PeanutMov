#!/usr/bin/env node
/**
 * BK-03 批次 E：备份解析卸载基准驱动（CDP）
 *
 * 把 `bench/backup-parse.html` 变成一条可重复执行的命令：开页 → `prepare()` → `run()` →
 * 落 JSON + Markdown 到 `docs/05-测试报告/evidence/bk03e-bench-<date>/`。
 *
 * 用法（另开一个终端跑 dev 服务，端口以实际生效的那个为准）：
 *   npx vite --port 5273 --strictPort
 *   node scripts/bench-backup-parse.cjs --url http://127.0.0.1:5273 --works 10000 --files 2 --rounds 3
 *   node scripts/bench-backup-parse.cjs --url http://127.0.0.1:5273 --works 1000 --files 1 --rounds 5
 *
 * 常用参数：
 *   --url      dev 服务基址（默认 http://127.0.0.1:5173）
 *   --port     CDP 端口（默认 9345，避开 SE-03 用的 9344 与本机其它会话的 9333）
 *   --works    铺多少部合成作品；--files 每部几条文件行（备份正文由生产导出链现做）
 *   --seed     数据集种子（默认 20261211，同种子 = 同一批标题）
 *   --rounds   轮数（每轮 ABBA 四遍）；--warmup 预热遍数
 *   --no-kill  复用已起的 Chrome，不代它启动/关闭
 *
 * 三条口径先说在前面，免得报告被读成别的：
 * 1. 这是 **dev 服务下的 Web 读数**：未压缩产物、桌面 Chrome。手机 WebView 的 IndexedDB 实现、
 *    CPU 与内存压力都不同，绝对值不外推；要手机数字得走真机那一轮。
 * 2. 数据是合成的，只保证「同一 seed 同一批标题」，不代表任何真实片库的量级分布。
 * 3. 判据是**主线程占用**（`maxBlockMs` / `longtask`），不是总耗时。卸载后 Worker 臂的总耗时
 *    含结构化克隆往返，可能不降；只要主线程不再被整段解析占住，验收标准⑤就是达成了。
 *
 * 另有一笔不属于本报告、但读本报告时必须知道的实测（2026-12-11 本机，同一个 Chrome 起法）：
 * 生产构建（`vite preview` 的 `dist`）里「建 Worker + 载模块 + 一个极小备份的完整往返」是
 * 9.6–14.4ms/遍（8 遍），dev 服务下同法 82.5–101.3ms/遍。也就是说 Worker 臂多出来的墙钟里，
 * 约 90ms 是 dev 未打包模块图的开销，APK 与 preview 产物里没有这一笔；剩下的主要是解析结果
 * 回主线程的结构化克隆——那一笔没有单独量过，别把它算成 Worker 的固定成本。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1];
  if (i >= 0) return true;
  return fallback;
}

function numArg(name, fallback) {
  const raw = arg(name);
  if (raw === null || raw === true) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

const WORKS = numArg('works', numArg('n', 10_000));
const FILES = numArg('files', 2);
const ROUNDS = numArg('rounds', 3);
const WARMUP = numArg('warmup', 1);
const SEED = numArg('seed', 20261211);
const CHUNK = numArg('chunk', 0);
const PORT = numArg('port', 9345);
const BASE = String(arg('url', `http://127.0.0.1:${numArg('dev', 5173)}`)).replace(/\/$/, '');
const NO_KILL = arg('no-kill', false) === true;
// 进程工作集采样：页面里的 `performance.memory` 看不见 `File.text()` 那份大串（实测字节型
// File 的堆增量恒为 0——Blink 把它挂在 V8 堆外的 external string 上），所以「有没有避免
// 一次性读入内存」只能问操作系统。`--no-rss` 关掉（本机没有 python + psutil 时自动跳过）。
const RSS = arg('no-rss', false) !== true;
const RSS_INTERVAL_MS = numArg('rss-interval', 20);
// 采样器自杀时限，只要大于整轮跑分即可（正常结束时驱动会先杀掉它）
const RSS_MAX_SECONDS = numArg('rss-max', 1800);
const BENCH_URL =
  `${BASE}/bench/backup-parse.html?works=${WORKS}&files=${FILES}&seed=${SEED}&rounds=${ROUNDS}&warmup=${WARMUP}` +
  (CHUNK ? `&chunk=${CHUNK}` : '');

const DAY = new Date().toISOString().slice(0, 10);
const OUT_DIR = arg('out') || path.join('docs', '05-测试报告', 'evidence', `bk03e-bench-${DAY}`);
const TS = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
];

/**
 * 跑之前先看一眼基址上真的是本页。
 *
 * 只判 HTTP 200 不够：SPA 的兜底路由对任何路径都回 `index.html`，200 也能来自
 * 端口上另一个项目的 dev 服务（本机 5173 就被别的项目占着）。所以要认页面里的标记。
 */
async function devServerUp() {
  try {
    const res = await fetch(`${BASE}/bench/backup-parse.html`);
    if (!res.ok) return false;
    return (await res.text()).includes('backup-parse.ts');
  } catch {
    return false;
  }
}

async function jsonUrl() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      if (res.ok) return await res.json();
    } catch (e) {
      /* 还没起来 */
    }
    await sleep(500);
  }
  throw new Error(`CDP 端口无响应：${PORT}`);
}

async function pickPage(list) {
  const page = list.find((p) => p.type === 'page' && p.url.includes('/bench/backup-parse.html'));
  if (page) return page;
  const any = list.find((p) => p.type === 'page');
  if (any) return any;
  const created = await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(BENCH_URL)}`, { method: 'PUT' });
  return created.json();
}

/**
 * 起 OS 级工作集采样器（`bench-rss-sampler.py`），返回 `{ stop() }`。
 * 起不来就返回 null 并在报告里写清原因——「没采到」和「采到但没有差别」是两回事。
 */
function startRssSampler(rootPid) {
  if (!RSS) return { unavailable: '本次用 --no-rss 关闭' };
  if (!rootPid) return { unavailable: '用 --no-kill 复用已有 Chrome，拿不到进程号，无法按窗口归因' };
  const script = path.join(__dirname, 'bench-rss-sampler.py');
  const out = path.join(OUT_DIR, `rss-${TS}.jsonl`);
  const child = spawn('python', [script, String(rootPid), out, String(RSS_INTERVAL_MS), String(RSS_MAX_SECONDS)], {
    stdio: 'ignore',
  });
  let dead = null;
  child.on('error', (e) => {
    dead = e.message;
  });
  return {
    out,
    unavailable: null,
    stop: () => {
      child.kill();
      if (dead) return { unavailable: `python 采样进程报错：${dead}` };
      const lines = fs.existsSync(out)
        ? fs
            .readFileSync(out, 'utf8')
            .split(/\r?\n/)
            .filter((l) => l.trim())
        : [];
      if (!lines.length) return { unavailable: `采样文件为空（python 或 psutil 不可用？）：${out}` };
      return { samples: lines.map((l) => JSON.parse(l)), out };
    },
  };
}

/** 把每遍的墙钟窗口对上采样点：峰值落在窗口内、基准取窗口前最后一个点 */
function attributeRss(samples, passes) {
  const sorted = [...samples].sort((a, b) => a.ts - b.ts);
  const rows = [];
  for (const pass of passes) {
    let base = null;
    let peak = null;
    let peakTotal = null;
    let baseTotal = null;
    for (const s of sorted) {
      if (s.ts <= pass.wallStartMs) {
        base = s.rendererMb;
        baseTotal = s.totalMb;
        continue;
      }
      if (s.ts > pass.wallEndMs) break;
      if (peak === null || s.rendererMb > peak) peak = s.rendererMb;
      if (peakTotal === null || s.totalMb > peakTotal) peakTotal = s.totalMb;
    }
    rows.push({
      arm: pass.arm,
      round: pass.round,
      order: pass.order,
      totalMs: pass.totalMs,
      baseMb: base,
      peakMb: peak,
      growMb: base !== null && peak !== null ? Math.round((peak - base) * 100) / 100 : null,
      peakTotalMb: peakTotal,
      growTotalMb: baseTotal !== null && peakTotal !== null ? Math.round((peakTotal - baseTotal) * 100) / 100 : null,
    });
  }
  return rows;
}

function launchChrome() {
  const exe = CHROME_CANDIDATES.find((p) => p && fs.existsSync(p));
  if (!exe) throw new Error('找不到 Chrome：设 CHROME_PATH，或用 --url 指向已起的服务并加 --no-kill');
  // 每次跑分一个独立 profile：备份正文与合成根都跟着 IndexedDB 走，
  // 复用上一次留下的数据集是最难看出来的一种基准污染
  const profile = path.join(process.env.TEMP || '/tmp', `bk03e-bench-profile-${PORT}-${TS}`);
  const child = spawn(
    exe,
    [
      '--headless=new',
      `--remote-debugging-port=${PORT}`,
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      // 堆读数两件事：不带精确开关时 usedJSHeapSize 是量化值；不带 expose-gc 就收不了垃圾、
      // 拿不到「本轮新增未回收」这一格。缺任何一条，页面会把相关字段报成 null 而不是猜。
      '--enable-precise-memory-info',
      '--js-flags=--expose-gc',
      '--remote-allow-origins=*',
      'about:blank',
    ],
    { detached: false, stdio: 'ignore' },
  );
  return { child, profile };
}

/** 与 `scripts/bench-local-search.cjs` 同一套最小 CDP 客户端：断线/超时都兜底 */
async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', rej, { once: true });
  });
  let id = 0;
  const pend = new Map();
  const logs = [];
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pend.has(m.id)) {
      pend.get(m.id)(m);
      pend.delete(m.id);
      return;
    }
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails;
      logs.push({ level: 'exception', text: (d.exception && d.exception.description) || d.text });
    }
    if (m.method === 'Runtime.consoleAPICalled') {
      logs.push({
        level: m.params.type,
        text: (m.params.args || []).map((a) => (a.value !== undefined ? String(a.value) : a.description || a.type)).join(' '),
      });
    }
  });
  const send = (method, params = {}, timeoutMs = 30000) =>
    new Promise((res, rej) => {
      if (ws.readyState !== 1) {
        rej(new Error('CDP_DISCONNECTED'));
        return;
      }
      const i = ++id;
      const timer = setTimeout(() => {
        pend.delete(i);
        rej(new Error(`CDP_TIMEOUT: ${method}`));
      }, timeoutMs);
      pend.set(i, (msg) => {
        clearTimeout(timer);
        res(msg);
      });
      ws.send(JSON.stringify({ id: i, method, params }));
    });
  ws.addEventListener('close', () => {
    for (const [, fn] of pend) fn({ error: { message: 'CDP_CLOSED' } });
    pend.clear();
  });
  await send('Runtime.enable');
  await send('Page.enable');

  const ev = async (expression, timeoutMs = 1_800_000) => {
    const r = await send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true, allowUnsafeEvalBlockedByCSP: true },
      timeoutMs,
    );
    if (r.error) throw new Error(`CDP_ERR: ${r.error.message}`);
    const detail = r.result && r.result.exceptionDetails;
    if (detail) {
      const d = detail.exception || {};
      throw new Error(`PAGE_ERR: ${d.description || d.value || detail.text}`);
    }
    return r.result.result.value;
  };
  return { send, ev, logs, close: () => ws.close() };
}

function r3(v) {
  return typeof v === 'number' ? Math.round(v * 1000) / 1000 : v;
}

function statRow(label, s) {
  if (!s || !s.count) return `| ${label} | — | — | — | — | — | — |`;
  return `| ${label} | ${s.count} | ${r3(s.mean)} | ${r3(s.median)} | ${r3(s.p95)} | ${r3(s.min)} | ${r3(s.max)} | ${r3(s.stdev)} |`;
}

function pct(a, b) {
  if (!a || !Number.isFinite(a) || a === 0) return '—';
  const v = ((b - a) / a) * 100;
  return `${v >= 0 ? '+' : ''}${v.toFixed(1)}%`;
}

function buildMarkdown(meta, prepare, report, runError) {
  const lines = [];
  lines.push(`# BK-03 备份解析基准报告：一次性读正文 / 分块流式 / Worker（${WORKS} 部 × ${FILES} 条文件行 / web）`);
  lines.push('');
  lines.push(`- 生成时间：${meta.generatedAt}`);
  lines.push(`- 数据集：合成 ${meta.works} 部作品、每部最多 ${meta.files} 条文件行，seed=${meta.seed}；正文 ${(meta.bytes / 1024 / 1024).toFixed(2)} MB`);
  lines.push(`- 口径：${meta.rounds} 轮 × 每轮 6 遍（三臂镜像序 一次性→流式→Worker→Worker→流式→一次性），预热 ${meta.warmup} 遍`);
  lines.push(`- 一次性臂与流式臂同走 \`parseBackupFile\`，只差 \`minStreamBytes\`（\`Infinity\` / \`0\`）；分块 ${meta.chunkBytes ? `${meta.chunkBytes} 字节` : '默认 256 KB'}`);
  lines.push(`- 环境：${meta.env}`);
  if (runError) lines.push(`- ⚠️ 跑分中断：${runError}（本报告只含已完成的部分）`);
  lines.push('');
  lines.push('> 三条不可外推的边界：dev 服务下的未压缩产物；桌面 Chrome ≠ 手机 WebView；');
  lines.push('> 合成数据集只保证「同一 seed 同一批标题」，不代表真实片库的量级分布。');
  lines.push('');
  lines.push('## 1. 备份正文');
  lines.push('');
  lines.push('| 项 | 值 |');
  lines.push('| --- | --- |');
  lines.push(`| 库里作品数 | ${prepare.worksInStore}（请求 ${prepare.worksRequested}） |`);
  lines.push(`| 文件行数 | ${prepare.fileRows} |`);
  lines.push(`| 备份内文件节点 | ${prepare.libraryFiles}（作品 ${prepare.libraryWorks}，触 ${prepare.indexCap} 上限：${prepare.truncated ? '是' : '否'}） |`);
  lines.push('| 备份口径 | ' + prepare.libraryScope + '（跑分页显式打开 `localFullIndexEnabled`，BK-02 决策 U2 默认是关的） |');
  lines.push(`| 正文字节 | ${prepare.bytes}（${(prepare.bytes / 1024 / 1024).toFixed(2)} MB） |`);
  lines.push(`| 摘要 | ${prepare.digest ? `${prepare.digest.slice(0, 16)}…` : '缺失'} |`);
  lines.push(`| schemaVersion | ${prepare.schemaVersion} |`);
  lines.push(`| 导出耗时（含 SHA-256） | ${prepare.exportMs} ms |`);
  lines.push(`| 铺数据耗时 | ${prepare.seedMs} ms |`);
  lines.push('');
  lines.push('## 2. 三条臂的耗时（单位 ms；「波动」= 总体标准差）');
  lines.push('');
  const armLabel = { main: '主线程 · 一次性读正文', stream: '主线程 · 分块流式', worker: 'Worker（生产路径）' };
  lines.push('| 指标 | 样本 | 均值 | 中位 | p95 | 最小 | 最大 | 标准差 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const arm of ['main', 'stream', 'worker']) lines.push(statRow(`${armLabel[arm]} totalMs`, report?.totalMs?.[arm]));
  for (const arm of ['main', 'stream', 'worker']) {
    lines.push(statRow(`${armLabel[arm]} 最长占用 maxBlockMs`, report?.maxBlockMs?.[arm]));
  }
  lines.push('');
  lines.push('主线程长任务（≥50ms 才计入，故与 `maxBlockMs` 不是一回事）：');
  lines.push('');
  lines.push('| 臂 | 条数 | 合计 ms | 单条最大 ms |');
  lines.push('| --- | --- | --- | --- |');
  for (const arm of ['main', 'stream', 'worker']) {
    const l = report?.longTask?.[arm];
    lines.push(`| ${armLabel[arm]} | ${l?.count ?? '—'} | ${r3(l?.sumMs)} | ${r3(l?.maxMs)} |`);
  }
  lines.push('');
  lines.push('## 3. 堆用量（单位 MB，`performance.memory.usedJSHeapSize` 增量）');
  lines.push('');
  const mp = report?.memoryProbe;
  if (!mp) {
    lines.push('> 未取到探针读数（跑分中断或页面探针不可用），本节不作结论。');
  } else if (!mp.ok) {
    lines.push(`> 探针失败：${mp.error}`);
  } else {
    lines.push(
      `> 一次性读正文的那份大串：正文 ${((mp.bodyBytes || 0) / 1048576).toFixed(2)} MB（UTF-8）→ ` +
        `UTF-16 推算 ${(mp.utf16Mb ?? 0).toFixed(2)} MB，实测堆增量 ${(mp.heapGrowMb ?? Number.NaN).toFixed(2)} MB` +
        `（gc ${mp.gcAvailable ? '可用' : '不可用'}）。`,
    );
    lines.push('> ');
    lines.push('> 这一格只量「多复制一份正文」的成本：跑分页自己留着 `state.text`（基准产物，生产路径没有），');
    lines.push('> 所以堆读数只在**本次跑分内部互比**，不与生产绝对值对齐。');
  }
  lines.push('');
  lines.push('| 臂 | 样本 | 均值 | 中位 | p95 | 最小 | 最大 | 标准差 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const arm of ['main', 'stream', 'worker']) lines.push(statRow(`${armLabel[arm]} 每遍堆增长`, report?.heapGrowMb?.[arm]));
  lines.push('');
  lines.push(`> 「每遍堆增长」= 解析返回瞬间（未收垃圾）减去本轮起点的 \`usedJSHeapSize\`：本轮产生的垃圾还计着数，`);
  lines.push('> 所以它是峰值代理而不是精确峰值。分块臂若确实不再产生整篇 UTF-16 串，这一格应当显著低于一次性臂。');
  lines.push('');
  lines.push('## 4. 分段耗时（哪一段属于臂、哪一段三条臂都一样）');
  lines.push('');
  const ph = report?.phases;
  if (!ph) {
    lines.push('> 未取到分段读数（跑分中断），本节不作结论。');
  } else if (!ph.ok) {
    lines.push(`> 分段探针失败：${ph.error}`);
  } else {
    lines.push(`> 每段取 ${ph.repeats} 次里的最小值，单位 ms。共用段 = 归一化 + 正则化 + SHA-256（A6② 的摘要对账，分块与否都要走）。`);
    lines.push('');
    lines.push('| 段 | ms | 属于 |');
    lines.push('| --- | --- | --- |');
    lines.push(`| \`await file.text()\` | ${r3(ph.readTextMs)} | 仅一次性臂（流式臂不做这一步） |`);
    lines.push(`| \`JSON.parse(整篇)\` | ${r3(ph.jsonParseMs)} | 仅一次性臂 |`);
    lines.push(`| \`readJsonStream(分块)\` | ${r3(ph.streamMs)} | 仅流式臂 |`);
    lines.push(`| \`normalizeBackupFile\` | ${r3(ph.normalizeMs)} | 两条臂共用 |`);
    lines.push(`| \`digestInputOf\`（正则化串） | ${r3(ph.canonicalMs)} | 两条臂共用 |`);
    lines.push(`| \`sha256HexOfBytes\` | ${r3(ph.digestMs)} | 两条臂共用 |`);
    lines.push('');
    lines.push(
      `> 正则化串 ${(ph.canonicalChars ?? 0).toLocaleString('en-US')} 字符——这一格就是 BK-03 第 5 条**没消掉**的那份内存：` +
        `摘要对账要求全量正则化，分块只消掉了正文那份 UTF-16 串。`,
    );
    lines.push(
      `> 流式臂向字节源要了 ${ph.streamReads} 次、共 ${(ph.streamReadBytes ?? 0).toLocaleString('en-US')} 字节` +
        `（正文 ${(meta.bytes / 1048576).toFixed(2)} MB）；分块是否真在滑动，看这两格。`,
    );
    lines.push(`> 流式结果与 \`JSON.parse(整篇)\` 签名一致：**${ph.streamSignatureMatches ? '是' : '否'}**`);
  }
  lines.push('');
  lines.push('## 5. 进程工作集（OS 级读数，内存这一格以本节为准）');
  lines.push('');
  const rss = meta.rss;
  if (!rss || rss.unavailable) {
    lines.push(`> 未采样：${rss?.unavailable ?? '驱动未启用'}。本节不作结论——「没测到」不等于「没有差别」。`);
  } else {
    lines.push(`> ${rss.note}`);
    lines.push('');
    lines.push(`> 采样点 ${rss.samples} 个、间隔 ${rss.intervalMs} ms。`);
    lines.push('');
    lines.push('| 臂 | 样本 | 峰值均值 | 峰值中位 | 峰值最大 | 增量中位 | 增量最大 |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- |');
    const groups = {};
    for (const row of rss.rows ?? []) (groups[row.arm] ||= []).push(row);
    const agg = (list, key) => {
      const v = list.map((row) => row[key]).filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
      if (!v.length) return null;
      return {
        n: v.length,
        mean: Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 100) / 100,
        median: v[Math.floor(v.length / 2)],
        max: v[v.length - 1],
      };
    };
    for (const arm of ['main', 'stream', 'worker']) {
      const peak = agg(groups[arm], 'peakMb');
      const grow = agg(groups[arm], 'growMb');
      lines.push(
        `| ${armLabel[arm]} | ${peak?.n ?? '—'} | ${r3(peak?.mean)} | ${r3(peak?.median)} | ${r3(peak?.max)} | ` +
          `${r3(grow?.median)} | ${r3(grow?.max)} |`,
      );
    }
    lines.push('');
    lines.push('逐遍（`基准` 是该遍开始前最后一个采样点）：');
    lines.push('');
    lines.push('| 轮 | 序 | 臂 | 基准 MB | 峰值 MB | 增量 MB | 进程树峰值 MB |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- |');
    for (const row of rss.rows ?? []) {
      lines.push(
        `| ${row.round} | ${row.order} | ${armLabel[row.arm] ?? row.arm} | ${r3(row.baseMb)} | ${r3(row.peakMb)} | ` +
          `${r3(row.growMb)} | ${r3(row.peakTotalMb)} |`,
      );
    }
  }
  lines.push('');
  lines.push('## 6. 逐遍明细');
  lines.push('');
  lines.push('| 轮 | 序 | 臂 | totalMs | 最长占用 | 堆增长 MB | 采样拍数 | 长任务数 | 长任务合计 | 签名一致 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const p of report?.passes ?? []) {
    lines.push(
      `| ${p.round} | ${p.order} | ${armLabel[p.arm] ?? p.arm} | ${r3(p.totalMs)} | ${r3(p.maxBlockMs)} | ${r3(p.heapGrowMb)} | ` +
        `${p.ticks} | ${p.longTaskCount} | ${r3(p.longTaskSumMs)} | ${p.signature === report.signatures?.main ? '是' : '否'} |`,
    );
  }
  lines.push('');
  lines.push('> `采样拍数` 为 0 表示那一遍的定时器一次都没跑到，`最长占用` 就不作数（探针失效不等于没有阻塞）。');
  lines.push('> 跑分页在每遍结束前会补等 60ms 让被推迟的定时器补跑，就是为了拿到这一格。');
  lines.push('');
  if (report) {
    lines.push('## 7. A/B 汇总（相对一次性读正文那条臂）');
    lines.push('');
    lines.push('| 指标 | 一次性（中位） | 流式（中位） | 流式相对一次性 | Worker（中位） | Worker 相对一次性 |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    const row = (label, key, unit) => {
      // `report[key][arm]` 是统计对象（均值/中位/p95…），这里要的是中位；直接丢给 r3 会印成 [object Object]
      const m = report[key]?.main?.median;
      const s = report[key]?.stream?.median;
      const w = report[key]?.worker?.median;
      lines.push(`| ${label} | ${r3(m)} | ${r3(s)} | ${pct(m, s)}${unit ? ` ${unit}` : ''} | ${r3(w)} | ${pct(m, w)}${unit ? ` ${unit}` : ''} |`);
    };
    row('totalMs', 'totalMs');
    row('maxBlockMs', 'maxBlockMs');
    row('每遍堆增长 MB', 'heapGrowMb');
    if (rss?.rows?.length) {
      const medBy = (arm, key) => {
        const v = rss.rows.filter((r) => r.arm === arm).map((r) => r[key]).filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
        return v.length ? v[Math.floor(v.length / 2)] : null;
      };
      lines.push(
        `| 工作集峰值 MB | ${r3(medBy('main', 'peakMb'))} | ${r3(medBy('stream', 'peakMb'))} | ` +
          `${pct(medBy('main', 'peakMb'), medBy('stream', 'peakMb'))} | ${r3(medBy('worker', 'peakMb'))} | ` +
          `${pct(medBy('main', 'peakMb'), medBy('worker', 'peakMb'))} |`,
      );
      lines.push(
        `| 工作集增量 MB | ${r3(medBy('main', 'growMb'))} | ${r3(medBy('stream', 'growMb'))} | ` +
          `${pct(medBy('main', 'growMb'), medBy('stream', 'growMb'))} | ${r3(medBy('worker', 'growMb'))} | ` +
          `${pct(medBy('main', 'growMb'), medBy('worker', 'growMb'))} |`,
      );
    }
    lines.push(`| maxBlockMs（最大） | ${r3(report.maxBlockMs.main.max)} | ${r3(report.maxBlockMs.stream.max)} | ` +
      `${pct(report.maxBlockMs.main.max, report.maxBlockMs.stream.max)} | ${r3(report.maxBlockMs.worker.max)} | ` +
      `${pct(report.maxBlockMs.main.max, report.maxBlockMs.worker.max)} |`);
    lines.push('');
    lines.push(`三条臂解析结果一致：**${report.equivalent ? '是' : '否'}**（签名 ${report.signatures?.main ?? '—'}）`);
    lines.push('');
    lines.push('> 两个判据分管两件事：Worker 臂买的是「主线程不再被整段解析占住」（`maxBlockMs` / 长任务），');
    lines.push('> `totalMs` 含一次结构化克隆往返，持平或略升都在预期内；分块臂买的是「不再一次性搬整篇正文进内存」');
    lines.push('> （每遍堆增长），它的 `totalMs` 是逐值 `JSON.parse` 换来的代价——涨多少要看这一格，不看签名。');
    lines.push('> 流式臂的 `maxBlockMs` 只有在分块之间真的让出主线程时才会降；只让出微任务的话这一格不降，');
    lines.push('> 那不是失败，是「分块没换来让出」这条事实本身，要照实写。');
  }
  lines.push('');
  lines.push('## 8. 未覆盖面');
  lines.push('');
  lines.push('- [ ] 手机 WebView（华为/OPPO）同档读数——绝对值不可与本报告互比');
  lines.push('- [ ] 真实用户备份（含 `playbackProgress`、`skipMarks` 大表）而非合成投影行');
  lines.push('- [ ] 导入全程（解析只是第一段，写库仍在主线程事务里，§3.4）');
  lines.push('');
  return lines.join('\n');
}

async function main() {
  if (!(await devServerUp())) {
    throw new Error(`dev 服务没在跑或页面不可达：${BASE}（先在另一个终端跑 npx vite --port ${numArg('dev', 5173)}）`);
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const chrome = NO_KILL ? null : launchChrome();

  const list = await jsonUrl();
  const page = await pickPage(list);
  const cdp = await connect(page.webSocketDebuggerUrl);
  console.log(`· CDP 已连 → ${page.url}`);
  await cdp.send('Page.navigate', { url: BENCH_URL });
  for (let i = 0; i < 60; i += 1) {
    const ok = await cdp.ev('!!window.__BK03E', 20000).catch(() => false);
    if (ok) break;
    await sleep(1000);
  }
  const constants = await cdp.ev('window.__BK03E.constants', 30000);
  console.log(`· 页面就绪：文件行上限 ${constants.indexCap}，备份 schemaVersion ${constants.schemaVersion}`);

  console.log(`· prepare：铺 ${WORKS} 部 × ${FILES} 条文件行 + 走生产导出（10k 档可能要一两分钟）…`);
  const prepare = await cdp.ev('window.__BK03E.prepare()', 1_800_000);
  if (!prepare.ok) {
    console.log(`  准备失败：${prepare.error}`);
  } else {
    console.log(
      `  文件节点 ${prepare.libraryFiles} / 作品 ${prepare.libraryWorks}（库里作品 ${prepare.worksInStore}），` +
        `正文 ${(prepare.bytes / 1024 / 1024).toFixed(2)} MB，导出 ${prepare.exportMs}ms${prepare.truncated ? '（触上限）' : ''}`,
    );
  }

  let report = null;
  let runError = null;
  const rss = startRssSampler(chrome?.child?.pid ?? null);
  if (rss.unavailable) console.log(`· 工作集采样：跳过（${rss.unavailable}）`);
  else console.log(`· 工作集采样：每 ${RSS_INTERVAL_MS}ms 一轮，写 ${rss.out}`);
  if (prepare.ok) {
    console.log(`· run：${ROUNDS} 轮 × 6 遍（三臂镜像序）+ 预热 ${WARMUP} 遍`);
    try {
      // 页面被系统回收 / 渲染进程崩掉时，prepare 那半份证据也要留在盘上
      report = await cdp.ev(`window.__BK03E.run(${JSON.stringify({ rounds: ROUNDS, warmup: WARMUP })})`, 1_800_000);
    } catch (e) {
      runError = e && e.message ? e.message : String(e);
      console.log(`  跑分中断：${runError}`);
    }
  }
  let rssResult = null;
  if (!rss.unavailable) {
    rssResult = rss.stop();
    if (rssResult.unavailable) console.log(`· 工作集采样：无读数（${rssResult.unavailable}）`);
    else if (report) {
      const rows = attributeRss(rssResult.samples, report.passes);
      rssResult = { ...rssResult, rows };
      const med = (list) => {
        const v = list.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
        return v.length ? Math.round(v[Math.floor(v.length / 2)] * 100) / 100 : null;
      };
      console.log(
        `· 工作集增量中位（渲染进程）：一次性 ${med(rows.filter((r) => r.arm === 'main').map((r) => r.growMb))} MB / ` +
          `流式 ${med(rows.filter((r) => r.arm === 'stream').map((r) => r.growMb))} MB / ` +
          `Worker ${med(rows.filter((r) => r.arm === 'worker').map((r) => r.growMb))} MB（${rows.length} 遍）`,
      );
    }
  }

  if (report) {
    console.log(
      `· 摘要：totalMs 中位 一次性 ${r3(report.totalMs.main.median)} / 流式 ${r3(report.totalMs.stream.median)} / ` +
        `Worker ${r3(report.totalMs.worker.median)}；最长占用 ${r3(report.maxBlockMs.main.max)} / ` +
        `${r3(report.maxBlockMs.stream.max)} / ${r3(report.maxBlockMs.worker.max)}；` +
        `堆增长中位 ${r3(report.heapGrowMb.main.median)} / ${r3(report.heapGrowMb.stream.median)} / ` +
        `${r3(report.heapGrowMb.worker.median)} MB；结果一致=${report.equivalent ? '是' : '否'}`,
    );
    const ph = report.phases;
    if (ph?.ok) {
      console.log(
        `· 分段：text ${r3(ph.readTextMs)} + JSON.parse ${r3(ph.jsonParseMs)} vs 流式 ${r3(ph.streamMs)}；` +
          `共用段 归一 ${r3(ph.normalizeMs)} / 正则 ${r3(ph.canonicalMs)} / SHA ${r3(ph.digestMs)}；` +
          `流式取块 ${ph.streamReads} 次 ${(ph.streamReadBytes ?? 0) / 1024 | 0}KB；等价=${ph.streamSignatureMatches ? '是' : '否'}`,
      );
    } else if (ph) {
      console.log(`· 分段探针失败：${ph.error}`);
    }
    const mp = report.memoryProbe;
    console.log(
      mp?.ok
        ? `· 正文堆探针：UTF-16 推算 ${mp.utf16Mb} MB，实测增量 ${mp.heapGrowMb} MB（gc ${mp.gcAvailable ? '可用' : '不可用'}）`
        : `· 正文堆探针：不可用（${mp?.error ?? '未执行'}）`,
    );
  }
  await cdp.ev('window.__BK03E.clear()', 120000).catch(() => null);

  const meta = {
    generatedAt: new Date().toISOString(),
    target: 'web',
    works: WORKS,
    files: FILES,
    seed: SEED,
    rounds: ROUNDS,
    warmup: WARMUP,
    bytes: prepare.bytes,
    chunkBytes: report?.chunkBytes ?? constants?.chunkBytes ?? null,
    streamMinBytes: constants?.streamMinBytes ?? null,
    chromeFlags: ['--headless=new', '--enable-precise-memory-info', '--js-flags=--expose-gc'],
    rss: rssResult
      ? {
          intervalMs: RSS_INTERVAL_MS,
          samples: rssResult.samples?.length ?? null,
          rows: rssResult.rows ?? null,
          unavailable: rssResult.unavailable ?? null,
          note:
            '渲染进程工作集（working set），来自 OS 级采样；页面 performance.memory 看不见 File.text() 那份' +
            '正文串（Blink 挂在 V8 堆外），故内存这一格以本表为准。工作集是高位水标，回收后不一定立刻回落，' +
            '所以读「同一轮内各臂的峰值差」比读绝对值可靠。',
        }
      : { unavailable: '未启用' },
    url: BENCH_URL,
    runError,
    constants,
    env: await cdp.ev('navigator.userAgent + " | deviceMemory=" + (navigator.deviceMemory || "?")', 30000).catch(() => 'unknown'),
  };
  const base = path.join(OUT_DIR, `web-n${WORKS}-f${FILES}-${TS}`);
  fs.writeFileSync(`${base}.json`, JSON.stringify({ meta, prepare, report, logs: cdp.logs.slice(-200) }, null, 2), 'utf8');
  fs.writeFileSync(`${base}.md`, buildMarkdown(meta, prepare, report, runError), 'utf8');
  console.log(`· 产物：${base}.json`);
  console.log(`        ${base}.md`);

  cdp.close();
  if (chrome) {
    try {
      chrome.child.kill('SIGTERM');
    } catch (e) {
      /* 已退出 */
    }
  }
}

// `--render <json 路径>`：只从既有 JSON 产物重出 Markdown。改了报告格式不必重跑基准——
// 读数是跑分当时的，重渲染只动排版。
const RENDER = arg('render');
if (typeof RENDER === 'string') {
  const loaded = JSON.parse(fs.readFileSync(RENDER, 'utf8'));
  const out = RENDER.replace(/\.json$/, '.md');
  fs.writeFileSync(out, buildMarkdown(loaded.meta, loaded.prepare, loaded.report, loaded.meta?.runError ?? null), 'utf8');
  console.log(`· 重出报告：${out}`);
  process.exit(0);
}

main().catch((e) => {
  console.error('基准跑失败：', e && e.message ? e.message : e);
  process.exitCode = 1;
});
