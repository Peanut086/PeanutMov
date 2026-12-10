#!/usr/bin/env node
/**
 * SE-03 决策探针：字段白名单（原阶梯 L1「减少字段」）到底改变了什么
 *
 * 方案第 3 条把「减少字段」列成降级阶梯的第一档，而 `fields` 白名单是在游标读出**之后**才过滤的——
 * 按构造就不省磁盘读，也不省扫行。要判断这一档该不该留，得量三件事：扫行数、去重候选数、得分。
 *
 * 前置：先跑一遍 `node scripts/bench-local-search.cjs --target web --n 19000 --files 3 …`
 * 并让页面停在已 `prepare()` 的状态（本脚本只读，不重铺数据、不重建索引）。
 *
 * 用法：node scripts/se03-l1-probe.cjs [--port 9344]
 *
 * 2026-12-10 实测（19k / files=3 / 267,778 行倒排）：扫行数与去重候选数在**每个词上都完全相同**
 * （2000/2000、628/628、1250/1250 与 200/200），只有最高分从 15 变 12——即该档只改排序权重，
 * 既不省时间也不省候选。据此把「删不删这一档」交回决策，而不是替用户静默删档。
 *
 * **同日决策：删。** 阶梯由四档收成三档，一个不减工作量的档就是把上一档那条 2000 行慢查询
 * 原样重跑一遍；字段白名单合并进真正收窄 `topK` 的两档，仍留在 `queryTokens` 的参数上。
 * 本脚本保留作判据：以后若把 `fields` 挪到游标之前（另建按字段的倒排），它又是待决项。
 */
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const PORT = Number(arg('port', 9344));

/** 与被测页面同一批词：热面孔（会把单 token 顶过行上限）+ 冷词 + 无命中词 */
const PROBE_KEYWORDS = ['警察', '战士', '传奇', '爱情', '警', '突击', '长安', '不存在片名zzz'];

const expression = `
  (async () => {
    const { localSearchIndexRepo } = await import('/src/db/repositories/localSearchIndexRepo.ts');
    const { tokenizeQueryRanked } = await import('/src/services/localSearchTokenizer.ts');
    const out = [];
    for (const kw of ${JSON.stringify(PROBE_KEYWORDS)}) {
      const tokens = tokenizeQueryRanked(kw).slice(0, 32).map((x) => x.token);
      const all = await localSearchIndexRepo.queryTokens(tokens, { limit: 200, budgetMs: Infinity });
      const title = await localSearchIndexRepo.queryTokens(tokens, {
        limit: 200, budgetMs: Infinity, fields: ['title', 'parsedTitle'],
      });
      out.push({
        kw,
        tokens: tokens.length,
        visited: [all.visited, title.visited],
        distinct: [all.scores.size, title.scores.size],
        stop: [all.stopReason, title.stopReason],
        topScore: [all.scores.size ? Math.max(...all.scores.values()) : 0,
                   title.scores.size ? Math.max(...title.scores.values()) : 0],
      });
    }
    return out;
  })()
`;

async function main() {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const page = list.find((p) => p.type === 'page' && p.url.includes('/bench/local-search.html'));
  if (!page) throw new Error(`端口 ${PORT} 上找不到跑分页（先起 dev 服务并跑一次 bench-local-search）`);

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', rej, { once: true });
  });
  let id = 0;
  const pend = new Map();
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pend.has(m.id)) {
      pend.get(m.id)(m);
      pend.delete(m.id);
    }
  });
  const send = (method, params = {}, timeoutMs = 60_000) =>
    new Promise((res, rej) => {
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

  await send('Runtime.enable');
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, 600_000);
  if (r.error) throw new Error(`CDP_ERR: ${r.error.message}`);
  if (r.result && r.result.exceptionDetails) {
    throw new Error(`PAGE_ERR: ${JSON.stringify(r.result.exceptionDetails).slice(0, 400)}`);
  }
  const rows = r.result.result.value;

  const pad = (cols) => cols.map((c, i) => String(c).padEnd(i === 0 ? 14 : 20)).join('');
  console.log(pad(['关键词', 'token', '扫行 全字段/仅标题', '去重候选 全/仅标题', '收手原因 全/仅标题', '最高分 全/仅标题']));
  for (const row of rows) {
    console.log(
      pad([
        row.kw,
        String(row.tokens),
        `${row.visited[0]}/${row.visited[1]}`,
        `${row.distinct[0]}/${row.distinct[1]}`,
        `${row.stop[0]}/${row.stop[1]}`,
        `${row.topScore[0]}/${row.topScore[1]}`,
      ]),
    );
  }
  console.log('');
  console.log('判读：两列「扫行」与「去重候选」若处处相同，则 L1 对成本无影响，只剩排序差异。');
  ws.close();
}

main().catch((e) => {
  console.error('探针失败：', e && e.message ? e.message : e);
  process.exitCode = 1;
});
