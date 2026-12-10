/**
 * 本地搜索预算与降级守卫（SE-03 批次 E）
 *
 * 与 `layerBoundaries` / `projectionGuards` / `lifecycleGuards` 同一类测试：断言不落在某一次
 * 改动上，而落在「以后谁都不许这样写」上。SE-03 立了四条纪律，每条都可能被下一次「顺手优化」
 * 悄悄破掉，所以每条都得有机器拦着：
 *
 * 1. **不许拿无限 `getAll()` 当降级方案**（方案原文的硬约束）。倒排与投影的读口一律有上界：
 *    游标有 `batchSize`/`stopEarly`，点查有 `LOCAL_WORKS_PICK_MAX`，倒排有每档 `topK` 与预算。
 *    一旦有人写 `store.getAll()`，「超预算」就从「降档 + 明说」变成「把整库读进内存」——
 *    那正是 50k 片库会白屏的那条路。
 * 2. **观测层不落盘**（决策 D3）。`searchDiagnostics` 只许待在内存里：进 kv 就要占版位、
 *    进备份就要考虑脱敏与体积，而它的全部价值是「这一轮慢在哪」这种几天后毫无意义的数。
 * 3. **每条降级出口都要记账**（方案验收：所有降级都有可观测计数）。新加一条 return 而忘了
 *    `recordQuery`，基准报告就会少一档，而少一档的报告读起来像「这一档从没发生过」。
 * 4. **阶梯只许往下收**：`level` 连续从 0 起、每档的 token 数/候选数/预算单调不增、
 *    第 0 档恒等于 SE-01 的现有常量。把 L0 改松会让「召回不变」这条历史结论失效。
 *
 * 与前几个守卫同一规矩：每条都配**正控制**（内置违规样例必须被同一个判据抓红），
 * 否则正则退化成永真断言、绿得毫无意义。扫描前一律摘注释——本仓库的注释里全是
 * 「不许调 `getAll()`」这种自指句子，不摘就假红。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  LOCAL_SEARCH_DEGRADE_LADDER,
  LOCAL_SEARCH_QUERY_BUDGET_MS,
  LOCAL_SEARCH_QUERY_MAX_TOKENS,
  LOCAL_SEARCH_QUERY_TOP_K,
} from '@/shared/constants';

// happy-dom 下 import.meta.url 不是 file: 协议，取进程工作目录（vitest 以仓库根启动）。
const ROOT = process.cwd();

/** 规则 1 的全文件范围：搜索链路自己的那几个文件（`libraryService` 太大，只查它的两个函数体） */
const SEARCH_PATH_FILES = [
  'src/db/repositories/localSearchIndexRepo.ts',
  'src/db/repositories/localWorksRepo.ts',
  'src/services/localSearchIndexService.ts',
  'src/services/localSearchTokenizer.ts',
  'src/services/searchDiagnostics.ts',
];
/** 规则 1/3 还要看这两个函数体所在的文件 */
const LIBRARY_SERVICE = 'src/services/libraryService.ts';
const INDEX_SERVICE = 'src/services/localSearchIndexService.ts';
const DIAGNOSTICS = 'src/services/searchDiagnostics.ts';

/** 无界读形态：`getAll(` 而**不是** `getAllKeys(`（后者只取主键，投影清账在用，有根范围） */
const UNBOUNDED_READ = /\.getAll\s*\(/;
/** 规则 2：观测层不许碰的三种持久化入口 */
const PERSISTENCE_TOKENS = [
  { label: "import '@/db/*'", pattern: /from\s*['"]@\/db\// },
  { label: 'withTx(', pattern: /\bwithTx\s*\(/ },
  { label: 'localStorage', pattern: /\blocalStorage\b/ },
  { label: 'indexedDB', pattern: /\bindexedDB\b/ },
];

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

const cache = new Map<string, string>();

function src(relPath: string): string {
  let text = cache.get(relPath);
  if (text === undefined) {
    text = stripComments(readFileSync(join(ROOT, relPath), 'utf8'));
    cache.set(relPath, text);
  }
  return text;
}

/** 从 `{` 起按括号配对截整块——按行号取体会随改动漂移，按名字取不会 */
function braceBlock(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  throw new Error('括号未闭合');
}

/**
 * 取成员方法体：`async name(` 与 `function name(` 两种写法都认。
 *
 * 不能直接拿签名后面的第一个 `{`——本仓库的签名爱写内联参数类型
 * （`opts: { signal?: AbortSignal } = {}`）与内联返回类型（`Promise<{ rows: T[]; truncated: boolean }>`），
 * 那两处都在函数体之前。所以先按配对跳过参数表，再跳过尖括号里的类型，才认第一个裸 `{`。
 */
function methodBody(relPath: string, name: string): string {
  const text = src(relPath);
  const matched = new RegExp(`(?:\\basync\\s+|\\bfunction\\s+)${name}\\s*\\(`).exec(text);
  if (!matched) throw new Error(`${relPath} 里找不到 ${name}()`);
  let i = text.indexOf('(', matched.index);
  let paren = 0;
  for (; i < text.length; i += 1) {
    if (text[i] === '(') paren += 1;
    else if (text[i] === ')') {
      paren -= 1;
      if (paren === 0) break;
    }
  }
  let angle = 0;
  for (let j = i + 1; j < text.length; j += 1) {
    if (text[j] === '<') angle += 1;
    else if (text[j] === '>') angle -= 1;
    else if (text[j] === '{' && angle === 0) return braceBlock(text, j);
  }
  throw new Error(`${relPath} 里找不到 ${name}() 的函数体`);
}

/** 规则 1 的判据：返回命中的位置清单（正控制与本仓扫描共用同一个函数） */
function unboundedReads(code: string): number {
  return [...code.matchAll(new RegExp(UNBOUNDED_READ.source, 'g'))].length;
}

describe('SE-03 守卫 1：降级方案不许变成无限读', () => {
  it('搜索链路文件里没有 `.getAll(`', () => {
    const hits = SEARCH_PATH_FILES.filter((file) => unboundedReads(src(file)) > 0);
    expect(hits).toEqual([]);
  });

  it('`queryLocalLibrary` 与 `queryWithLadder` 两个函数体里没有 `.getAll(`', () => {
    expect(unboundedReads(methodBody(LIBRARY_SERVICE, 'queryLocalLibrary'))).toBe(0);
    expect(unboundedReads(methodBody(INDEX_SERVICE, 'queryWithLadder'))).toBe(0);
  });

  it('正控制：判据真能抓出 `.getAll(`，也不会误伤 `getAllKeys(`', () => {
    expect(unboundedReads('const rows = await store.getAll(range);')).toBe(1);
    expect(unboundedReads('const keys = await store.index("by-root").getAllKeys(rootId);')).toBe(0);
  });

  it('投影点查有上界：`pickFor` 超上限要回报而不是静默少给', () => {
    const body = methodBody('src/db/repositories/localWorksRepo.ts', 'pickFor');
    expect(body).toContain('LOCAL_WORKS_PICK_MAX');
    expect(body).toContain('truncated');
  });
});

describe('SE-03 守卫 2：观测层只留内存（决策 D3）', () => {
  it('`searchDiagnostics` 不碰 db / kv / 备份 / 本地存储', () => {
    const code = src(DIAGNOSTICS);
    const hits = PERSISTENCE_TOKENS.filter((probe) => probe.pattern.test(code)).map((p) => p.label);
    expect(hits).toEqual([]);
    expect(code).not.toContain('backupService');
    expect(code).not.toContain('kvRepo');
  });

  it('正控制：同一判据抓得住一份「把样本写进 kv」的实现', () => {
    const bad = [
      "import { kvRepo } from '@/db/repositories/kvRepo';",
      'await kvRepo.set("diag", samples);',
      'withTx(["kv"], "readwrite", () => {});',
    ].join('\n');
    expect(PERSISTENCE_TOKENS.filter((probe) => probe.pattern.test(bad)).length).toBe(2);
  });
});

describe('SE-03 守卫 3：每条降级出口都记账', () => {
  it('`queryLocalLibrary` 领号、落账、取消三条都齐', () => {
    const body = methodBody(LIBRARY_SERVICE, 'queryLocalLibrary');
    expect(body).toContain('searchDiagnostics.begin(');
    expect(body).toContain('searchDiagnostics.recordQuery(');
    expect(body).toContain('searchDiagnostics.noteAbort(');
    // 记账排在任何 return 之前：漏一条就等于基准报告少一档
    expect(body.indexOf('searchDiagnostics.recordQuery(')).toBeLessThan(body.indexOf('return {'));
  });

  it('结果把档位与「结果过多」一起带回，界面才有话可说', () => {
    const body = methodBody(LIBRARY_SERVICE, 'queryLocalLibrary');
    expect(body).toContain('degradeLevel');
    expect(body).toContain('tooMany');
    expect(body).toContain('queryWithLadder(');
  });

  it('`queryWithLadder` 每弃用一档就记一次 reject', () => {
    const body = methodBody(INDEX_SERVICE, 'queryWithLadder');
    expect(body).toContain('searchDiagnostics.noteLevelReject(');
    expect(body).toContain('LOCAL_SEARCH_QUERY_HARD_DEADLINE_MS');
  });

  it('正控制：缺 `recordQuery` 的出口形态会被同一条断言抓红', () => {
    const forgetful = 'async function queryLocalLibrary() { const id = searchDiagnostics.begin(id); return {}; }';
    expect(forgetful.includes('searchDiagnostics.begin(')).toBe(true);
    expect(forgetful.includes('searchDiagnostics.recordQuery(')).toBe(false);
  });
});

describe('SE-03 守卫 4：阶梯只许往下收', () => {
  it('档位连续从 0 起', () => {
    expect(LOCAL_SEARCH_DEGRADE_LADDER.map((rung) => rung.level)).toEqual(
      LOCAL_SEARCH_DEGRADE_LADDER.map((_, index) => index),
    );
  });

  it('每档的 token 数 / 候选数 / 预算单调不增，且都不为零', () => {
    const compare = (key: 'maxTokens' | 'topK' | 'budgetMs') =>
      LOCAL_SEARCH_DEGRADE_LADDER.map((rung) => rung[key] as number);
    for (const key of ['maxTokens', 'topK', 'budgetMs'] as const) {
      const values = compare(key);
      expect(values.every((value) => value > 0), key).toBe(true);
      expect(
        values.every((value, index) => index === 0 || value <= (values[index - 1] as number)),
        `${key} 出现了「越降越宽」的档位`,
      ).toBe(true);
    }
  });

  it('第 0 档恒等于 SE-01 的现有常量（改它等于改历史召回结论）', () => {
    const base = LOCAL_SEARCH_DEGRADE_LADDER[0];
    expect(base?.maxTokens).toBe(LOCAL_SEARCH_QUERY_MAX_TOKENS);
    expect(base?.topK).toBe(LOCAL_SEARCH_QUERY_TOP_K);
    expect(base?.budgetMs).toBe(LOCAL_SEARCH_QUERY_BUDGET_MS);
    expect(base?.fields ?? null).toBeNull();
  });

  it('正控制：把「越降越宽」的阶梯喂给同一条判据会判红', () => {
    const broken = [2, 8];
    expect(broken.every((value, index) => index === 0 || value <= (broken[index - 1] as number))).toBe(false);
  });
});
