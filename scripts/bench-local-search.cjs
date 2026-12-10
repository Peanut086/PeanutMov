#!/usr/bin/env node
/**
 * SE-03 批次 D：本地搜索基准驱动（CDP）
 *
 * 把 `bench/local-search.html` 变成一条可重复执行的命令：开页 → `prepare()` → `run()` →
 * 落 JSON + Markdown 到 `docs/05-测试报告/evidence/se03-bench-<date>/`。
 *
 * 用法：
 *   node scripts/bench-local-search.cjs --target web --n 1000 --rounds 3 --abba
 *   node scripts/bench-local-search.cjs --target web --n 10000 --rounds 3
 *   node scripts/bench-local-search.cjs --target device --n 50000 --limit 6
 *
 * 常用参数：
 *   --url      dev 服务基址（web 默认 http://127.0.0.1:5173；device 必须是手机可达的局域网地址）
 *   --port     CDP 端口（默认 9344，避开本机其它会话占用的 9333）
 *   --files    每部作品几条文件行（默认 0；>0 才谈得上 L1「减少字段」的收益）
 *   --seed     数据集种子（默认 20261210，同种子 = 同一批标题）
 *   --rounds   轮数；--warmup 每轮预热遍数；--abba 交替点查开关；--limit 只跑前 N 个关键词
 *   --no-kill  web 模式下复用已起的 Chrome，不代它启动/关闭
 *
 * 两条口径先说在前面，免得报告被读成别的：
 * 1. **web 与 device 的数字不互比**。同一份代码在手机 WebView 与桌面 Chrome 上，
 *    IndexedDB 实现、CPU、内存压力全不同；跨档位比较只在同一 target 内成立。
 * 2. `--target device` 会把 App 的 WebView 导航到跑分页，跑完导航回根路径。
 *    这期间 App 界面是被占用的——别在此期间做别的真机验收。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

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

const TARGET = arg('target', 'web');
const WORKS = numArg('n', numArg('works', 1000));
const ROUNDS = numArg('rounds', 3);
const WARMUP = numArg('warmup', 2);
const ABBA = arg('abba', false) === true;
const LIMIT = numArg('limit', 0);
const FILES = numArg('files', 0);
const SEED = numArg('seed', 20261210);
const PORT = numArg('port', 9344);
const BASE = String(arg('url', `http://127.0.0.1:${numArg('dev', 5173)}`)).replace(/\/$/, '');
const NO_KILL = arg('no-kill', false) === true;
const BENCH_URL = `${BASE}/bench/local-search.html?works=${WORKS}&seed=${SEED}&files=${FILES}&rounds=${ROUNDS}&warmup=${WARMUP}&abba=${ABBA ? 1 : 0}&limit=${LIMIT}`;

const DAY = new Date().toISOString().slice(0, 10);
const OUT_DIR =
  arg('out') || path.join('docs', '05-测试报告', 'evidence', `se03-bench-${DAY}`);
const TS = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
];

function adb(cmd) {
  const parts = cmd.split(/\s+/);
  try {
    return execFileSync('adb', parts, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch (e) {
    if (e.status === 1) return '';
    throw e;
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
  const page = list.find((p) => p.type === 'page' && p.url.includes('/bench/local-search.html'));
  if (page) return page;
  const any = list.find((p) => p.type === 'page');
  if (any) return any;
  const created = await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(BENCH_URL)}`, { method: 'PUT' });
  return created.json();
}

function launchChrome() {
  const exe = CHROME_CANDIDATES.find((p) => p && fs.existsSync(p));
  if (!exe) throw new Error('找不到 Chrome：用 --url 指向已起的服务并加 --no-kill，或设 CHROME_PATH');
  // 每次跑分一个独立 profile：IndexedDB 跟着 profile 走，不复用上一次留下的数据集
  //（换了生成规则却量到旧数据，是最难看出来的一种基准污染）
  const profile = path.join(process.env.TEMP || '/tmp', `se03-bench-profile-${PORT}-${TS}`);
  const child = spawn(
    exe,
    [
      '--headless=new',
      `--remote-debugging-port=${PORT}`,
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--remote-allow-origins=*',
      'about:blank',
    ],
    { detached: false, stdio: 'ignore' },
  );
  return { child, profile };
}

function connectDevice() {
  const out = adb('shell pidof com.qoder.cinema');
  if (!out) throw new Error('设备上没有运行中的 App：先起 com.qoder.cinema/.MainActivity');
  const pid = out.split(/\s+/)[0];
  // 同 `real-device-probe.cjs`：WebView 的调试 socket 名带 pid，只转发这一条，不动别人的 forward
  adb(`forward tcp:${PORT} localabstract:webview_devtools_remote_${pid}`);
  return pid;
}

/** 与 `scripts/real-device-probe.cjs` 同一套最小 CDP 客户端：断线/超时都兜底 */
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
  if (!s) return `| ${label} | — | — | — | — | — | — |`;
  return `| ${label} | ${s.count} | ${r3(s.mean)} | ${r3(s.median)} | ${r3(s.p95)} | ${r3(s.min)} | ${r3(s.max)} | ${r3(s.stdev)} |`;
}

function pct(a, b) {
  if (!a || !Number.isFinite(a)) return '—';
  return `${((b - a) / a) * 100 >= 0 ? '+' : ''}${(((b - a) / a) * 100).toFixed(1)}%`;
}

function buildMarkdown(meta, prepare, rounds) {
  const lines = [];
  lines.push(`# SE-03 本地搜索基准报告（${meta.target} / ${meta.works} 部）`);
  lines.push('');
  lines.push(`- 生成时间：${meta.generatedAt}`);
  lines.push(`- 数据集：${meta.works} 部合成作品，seed=${meta.seed}，每部 ${meta.files} 条文件行；关键词 ${meta.keywords} 个`);
  lines.push(`- 口径：${rounds.length} 轮（每轮预热 ${meta.warmup} 遍）${meta.abba ? '，ABBA 交替「候选点查开/关」' : ''}`);
  lines.push(`- 环境：${meta.env}`);
  if (!prepare.ok) {
    lines.push(
      `- ⚠️ 这一档的索引没建起来（状态 ${prepare.indexState}）：` +
        '`buildOnce` 先用 `scanWorks` 收全根作品，触 `LOCAL_WORKS_QUERY_SCAN_CAP` 即判失败并保留旧索引。',
    );
    lines.push('  所以下面每条查询都走 `indexMissing` 的全表扫描路径——SE-03 的阶梯救不了这一档，要动的是建索引那一步。');
  }
  if (meta.runError) lines.push(`- ⚠️ 跑分中断：${meta.runError}（本报告只含已完成的部分）`);
  lines.push('');
  lines.push('> 两条不可外推的边界：web 与 device 的绝对值**不互比**（IndexedDB 实现与 CPU 都不同）；');
  lines.push('> 合成数据集只保证「同一 seed 同一批标题」，不代表任何真实片库的量级分布。');
  lines.push('');
  lines.push('## 1. 数据与索引');
  lines.push('');
  lines.push('| 项 | 值 |');
  lines.push('| --- | --- |');
  lines.push(`| 库内部数 | ${prepare.worksInStore} |`);
  lines.push(`| 倒排行数 | ${prepare.indexRows}（行上限 ${prepare.indexRowsCap}，触顶：${prepare.indexState === 'ready' ? (prepare.indexCapHit ? '是' : '否') : '未建成'}） |`);
  lines.push(`| 行/部 | ${prepare.indexRowsPerWork} |`);
  lines.push(`| 建索引耗时 | ${prepare.buildMs} ms |`);
  lines.push(`| 分词回退主线程批次 | ${prepare.workerFallbackBatches} |`);
  lines.push(`| 索引状态 | ${prepare.indexState}${prepare.error ? `（${prepare.error}）` : ''} |`);
  lines.push(`| 铺数据耗时 | ${prepare.seedMs} ms（本轮重铺：${prepare.seededNow ? '是' : '否'}） |`);
  lines.push('');
  lines.push('### 1.1 查询 token 分布（决策 D1：先量再决定动不动上限）');
  lines.push('');
  lines.push('| 关键词 | 展开 token 数 |');
  lines.push('| --- | --- |');
  for (const item of prepare.queryTokenSpread || []) lines.push(`| ${item.keyword} | ${item.tokens} |`);
  lines.push('');
  lines.push('## 2. 每轮耗时统计（单位 ms；「波动」= 总体标准差）');
  lines.push('');
  for (const round of rounds) {
    lines.push(`### ${round.label}`);
    lines.push('');
    lines.push('| 指标 | 样本 | 均值 | 中位 | p95 | 最小 | 最大 | 标准差 |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
    lines.push(statRow('totalMs', round.stats.totalMs));
    lines.push(statRow('indexMs', round.stats.indexMs));
    lines.push(statRow('visited（倒排扫行）', round.stats.visited));
    lines.push(statRow('scanned（投影读行）', round.stats.scanned));
    lines.push('');
    lines.push('降级与预算读数：');
    lines.push('');
    lines.push('| 关键词 | token | 档位 | 试了几档 | 收手原因 | visited | candidates | scanned | totalMs | indexMs | tooMany |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const k of round.runs) {
      lines.push(
        `| ${k.keyword} | ${k.queryTokens} | L${k.level} | ${k.attempts} | ${k.stopReason} | ${k.visited} | ${k.candidates} | ${k.scanned} | ${r3(k.totalMs)} | ${r3(k.indexMs)} | ${k.tooMany ? '是' : '否'} |`,
      );
    }
    lines.push('');
    const c = round.counters || {};
    lines.push(
      `计数：档位采纳 ${(c.levelHits || []).join('/')}、档位弃用 ${(c.levelRejects || []).join('/')}、` +
        `tooMany ${c.tooMany ?? 0}、indexPartial ${c.indexPartial ?? 0}、indexMissing ${c.indexMissing ?? 0}、` +
        `aborted ${c.aborted ?? 0}、路径 ${JSON.stringify(c.byPath || {})}`,
    );
    lines.push('');
  }
  const on = rounds.filter((r) => r.candidateLookup);
  const off = rounds.filter((r) => !r.candidateLookup);
  if (on.length && off.length) {
    const med = (list, key) => list.reduce((acc, r) => acc + r.stats[key].median, 0) / list.length;
    lines.push('## 3. 候选点查 A/B（批次 C）');
    lines.push('');
    lines.push('| 指标 | 点查开（中位） | 点查关（中位） | 点查开相对点查关 |');
    lines.push('| --- | --- | --- | --- |');
    for (const key of ['totalMs', 'indexMs', 'scanned', 'visited']) {
      const a = r3(med(on, key));
      const b = r3(med(off, key));
      lines.push(`| ${key} | ${a} | ${b} | ${pct(b, a)} |`);
    }
    lines.push('');
    lines.push('> 判据：`scanned` 应从「整根投影行」降到「候选数级」；`totalMs` 的降幅就是批次 C 的收益。');
    lines.push('> 若 `indexMissing` 或 `tooMany` 非零，说明这一档已经跑到降级链，耗时对比要连着 §2 的档位一起读。');
  }
  lines.push('');
  lines.push('## 4. 结论待填');
  lines.push('');
  lines.push('- [ ] 1k / 10k / 50k 三档是否都在预算内（硬截止 800ms）');
  lines.push('- [ ] 超预算档位是否都落到「结果过多，请补充条件」而不是白屏或空结果');
  lines.push('- [ ] L1（减少字段）是否真有收益——无收益则该档从阶梯里删掉（要 `--files N` 铺出 `fileName` 行才谈得上，`--files 0` 这一档测不到它）');
  lines.push('- [ ] 上限（`LOCAL_SEARCH_INDEX_MAX_ROWS` / `LOCAL_WORKS_QUERY_SCAN_CAP`）是否需要调整（决策 D1：量完再说）');
  lines.push('');
  return lines.join('\n');
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  let chrome = null;
  let devicePid = null;
  if (TARGET === 'device') {
    devicePid = connectDevice();
  } else {
    chrome = launchChrome();
  }

  const list = await jsonUrl();
  const page = await pickPage(list);
  const cdp = await connect(page.webSocketDebuggerUrl);
  console.log(`· CDP 已连：${TARGET}${devicePid ? ` pid=${devicePid}` : ''} → ${page.url}`);
  await cdp.send('Page.navigate', { url: BENCH_URL });
  for (let i = 0; i < 60; i += 1) {
    const ok = await cdp.ev('!!window.__SE03', 20000).catch(() => false);
    if (ok) break;
    await sleep(1000);
  }
  const constants = await cdp.ev('window.__SE03.constants', 30000);
  const keywords = await cdp.ev('window.__SE03.keywords', 30000);
  console.log(`· 页面就绪：阶梯 ${constants.ladder.map((l) => `L${l.level}:${l.topK}/${l.budgetMs}ms`).join(' ')}，扫描上限 ${constants.scanCap}`);

  console.log('· prepare：铺数据 + 建索引（50k 档可能要几分钟）…');
  const prepare = await cdp.ev('window.__SE03.prepare()', 1_800_000);
  if (!prepare.ok) {
    console.log(`  索引未就绪：${prepare.indexState} / ${prepare.error || '无错误信息'}（倒排行 ${prepare.indexRows}）`);
    console.log('  → 这一档的查询全部走全表扫描，正是 SE-03 要暴露的状态，照跑');
  } else {
    console.log(`  倒排 ${prepare.indexRows} 行 / ${prepare.worksInStore} 部（行/部 ${prepare.indexRowsPerWork}，建索引 ${prepare.buildMs}ms）`);
  }

  console.log(`· run：${ROUNDS} 轮 × ${LIMIT > 0 ? LIMIT : keywords.length} 词${ABBA ? '（ABBA）' : ''}`);
  // 页面被系统回收 / 渲染进程崩掉时，prepare 那半份证据也要留在盘上
  let rounds = [];
  let runError = null;
  try {
    rounds = await cdp.ev(
      `window.__SE03.run(${JSON.stringify({ rounds: ROUNDS, warmup: WARMUP, abba: ABBA, limitKeywords: LIMIT })})`,
      1_800_000,
    );
  } catch (e) {
    runError = e && e.message ? e.message : String(e);
    console.log(`  跑分中断：${runError}`);
  }
  const snapshot = runError ? null : await cdp.ev('window.__SE03.snapshot()', 120000).catch(() => null);

  const meta = {
    generatedAt: new Date().toISOString(),
    target: TARGET,
    works: WORKS,
    seed: SEED,
    files: FILES,
    rounds: ROUNDS,
    warmup: WARMUP,
    abba: ABBA,
    keywords: LIMIT > 0 ? LIMIT : keywords.length,
    url: BENCH_URL,
    runError,
    constants,
    env: await cdp.ev('navigator.userAgent + " | deviceMemory=" + (navigator.deviceMemory || "?")', 30000),
  };
  const base = path.join(OUT_DIR, `${TARGET}-n${WORKS}-${TS}`);
  fs.writeFileSync(`${base}.json`, JSON.stringify({ meta, prepare, rounds, snapshot, logs: cdp.logs.slice(-200) }, null, 2), 'utf8');
  fs.writeFileSync(`${base}.md`, buildMarkdown(meta, prepare, rounds), 'utf8');
  console.log(`· 产物：${base}.json`);
  console.log(`        ${base}.md`);

  const first = rounds[0];
  if (first) {
    console.log(
      `· 摘要：totalMs 中位 ${r3(first.stats.totalMs.median)} / p95 ${r3(first.stats.totalMs.p95)}，` +
        `scanned 中位 ${r3(first.stats.scanned.median)}，降级轮 ${first.counters.tooMany}/${first.runs.length}`,
    );
  }

  cdp.close();
  if (TARGET === 'device') adb(`forward --remove tcp:${PORT}`);
  if (chrome && !NO_KILL) {
    try {
      chrome.child.kill('SIGTERM');
    } catch (e) {
      /* 已退出 */
    }
  }
}

main().catch((e) => {
  console.error('基准跑失败：', e && e.message ? e.message : e);
  process.exitCode = 1;
});
