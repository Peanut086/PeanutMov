/**
 * B6：类型逃逸计数门（棘轮）
 *
 * 起因不是现在有多脏——`src` 全 603 个文件里 `any` 落点只有 5 处、`@ts-*` 指令 0 处，
 * 这份账干净得几乎不需要守卫。要防的是**它悄悄变脏**：类型收口一旦打洞，下一个人在同一处
 * 加第二个洞的成本是零，而 `vue-tsc` 全绿看不出任何异常（B5 拆类型契约时逐处核对过这 5 处，
 * 都是平台桥与 `showSaveFilePicker` 这类真实缺口，不是懒得写类型）。
 *
 * 与视图体量棘轮同一套规矩：
 *
 * 1. **不许超过记录值**：想多一个洞必须显式改这里的数字，改数的那笔就是评审点。
 * 2. **记录值不许比实况松过 SLACK**：洞补掉了要把数字压下来，否则棘轮咬不住。
 * 3. 扫描面为空即抛错——目录移动后静默数到 0 是全绿的最坏形态。
 *
 * `as unknown as` 单列一档：它是本仓**认可**的收口写法（原生桥、WebDAV 响应体、Crypto 亚字节
 * 视图都靠它把外部形状落成内部类型），所以只锁增量、不当缺陷记账，SLACK 也给得宽。
 *
 * 口径边界（写死在这里，避免以后被当成漏判）：
 * - 只扫 `src/**\/*.ts|*.vue`，不含 `.d.ts`：环境声明面本就是 `declare const __APP_VERSION__: any`
 *   这种外部注入，`src/env.d.ts` 那两处不进账；
 * - 不含 `tests/**`：桩件密集（实测 285 处，绝大多数是给 `vi.mock` 补形状），测试里的 `any`
 *   不污染生产契约；
 * - 计数前一律摘注释：本仓的说明文字很长，散文里出现 `any` 不算实现。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { describe, expect, it } from 'vitest';

// happy-dom 下 import.meta.url 不是 file: 协议，取进程工作目录（vitest 以仓库根启动）。
const ROOT = process.cwd();
const SRC = join(ROOT, 'src');

interface Metric {
  key: string;
  label: string;
  /** 命中即计一条的正则集（同一行被两条规则各抓一次时分别进各自档） */
  patterns: RegExp[];
  /** 记录上限 */
  limit: number;
  /** 允许的上限与实况之差：超过就得把数字压下来 */
  slack: number;
  /** 这一档为什么存在/为什么给这个数 */
  note: string;
}

const METRICS: Metric[] = [
  {
    key: 'anyKeyword',
    label: '`any` 落点',
    // 五条规则互不重叠：`as any` / `: any`（含 `: any[]`）/ 泛型头 `<any`（含 `<any[]>`）/
    // 泛型尾 `, any>` 与 `, any[]`。刻意不写裸 `, any`——那是 `{ all, any, not }` 这种解构。
    patterns: [/\bas\s+any\b/g, /:\s*any\b/g, /<\s*any\b/g, /,\s*any\s*>/g, /,\s*any\s*\[\]/g],
    // 实况 5：`downloadPlugin.ts` 2（插件句柄 + `registerPlugin<any>`）、`downloadService.ts` 1
    // （`showSaveFilePicker` 未在 lib.dom 里）、`lineProbeService.ts` 1（错误对象的 `code`）、
    // `NetdiskSettingsView.vue` 1（表单值直传枚举位）
    limit: 5,
    slack: 2,
    note: '新增一处要说明为什么不能用 `unknown` + 收窄，或联合类型',
  },
  {
    key: 'tsDirective',
    label: '`@ts-ignore` / `@ts-expect-error` / `@ts-nocheck`',
    patterns: [/@ts-(ignore|expect-error|nocheck)\b/g],
    // 实况 0：本仓没有一条抑制指令。给了 0 上限，就是要加只能加 `as unknown as` 那条路
    limit: 0,
    slack: 0,
    note: '要绕过类型检查请改用 `as unknown as`，别关掉整行/整文件的检查',
  },
  {
    key: 'doubleCast',
    label: '`as unknown as`（认可的双段断言）',
    patterns: [/\bas\s+unknown\s+as\b/g],
    // 实况 29，集中在 `backupEncryption.ts`(8) / `pipService.ts`(5) / `backupParse.ts`(5)。
    // 第 29 处是 F10 版本侦探把 KV 缓存的整份报告收进 `DetectiveRow`（外部 JSON 形状 → 内部类型），
    // 同档其余用法一致；逐字段重述 34 个读数只会把口径写两遍。
    limit: 29,
    slack: 6,
    note: '这一档只锁增量；把外部形状落成内部类型时它是首选，但堆多了说明边界该建类型了',
  },
];

/** 摘掉块注释与行注释（与其他守卫同一口径：说明文字里的词不算实现） */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function srcFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) srcFiles(full, out);
    else if (/\.(ts|vue)$/.test(entry) && !entry.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

const FILES = srcFiles(SRC).map((full) => relative(ROOT, full).split(sep).join('/'));

function countIn(code: string, patterns: RegExp[]): number {
  let n = 0;
  for (const re of patterns) n += (code.match(re) || []).length;
  return n;
}

/** 某一档的总数与逐文件明细（明细用于报错时指认现场） */
function measure(metric: Metric): { total: number; top: string[] } {
  const hits: Array<[number, string]> = [];
  for (const rel of FILES) {
    const n = countIn(stripComments(readFileSync(join(ROOT, rel), 'utf8')), metric.patterns);
    if (n) hits.push([n, rel]);
  }
  hits.sort((a, b) => b[0] - a[0]);
  return {
    total: hits.reduce((s, [n]) => s + n, 0),
    top: hits.slice(0, 8).map(([n, rel]) => `${rel}(${n})`),
  };
}

describe('类型逃逸棘轮（B6）', () => {
  it.each(METRICS)('$label 不超过记录上限 $limit 处（$note）', (metric) => {
    const { total, top } = measure(metric);
    expect(
      total,
      `${metric.label} 现有 ${total} 处 > 上限 ${metric.limit} 处。现场：${top.join(' ') || '(无)'}`,
    ).toBeLessThanOrEqual(metric.limit);
  });

  it.each(METRICS)('$label 的记录值不松过实况 $slack 处', (metric) => {
    const { total } = measure(metric);
    expect(
      metric.limit - total,
      `${metric.label} 已降到 ${total} 处，上限还挂在 ${metric.limit}：把数字压下来，棘轮才咬得住`,
    ).toBeLessThanOrEqual(metric.slack);
  });

  it('扫到了源码文件（防目录移动后静默数到 0 全绿）', () => {
    expect(FILES.length).toBeGreaterThan(500);
    // 已知的洞必须逐个还在：扫描口径若失效，这几条会先红
    expect(measure(METRICS[0]).top.join(' ')).toContain('src/native/downloadPlugin.ts');
    expect(measure(METRICS[2]).top.join(' ')).toContain('src/services/backupEncryption.ts');
  });

  it('正控制：人造的洞会被抓到', () => {
    const dirty = 'const a = x as any;\nlet b: any = null;\nconst c = registerPlugin<any>(d);\nconst e = f as unknown as G;\n// @ts-ignore';
    expect(countIn(dirty, METRICS[0].patterns)).toBe(3);
    expect(countIn(dirty, METRICS[2].patterns)).toBe(1);
    // 指令档只数真正的指令写法
    expect(countIn(dirty, METRICS[1].patterns)).toBe(1);
  });

  it('正控制：注释里的词与解构同名变量都不进账', () => {
    const prose = '/* 这里不要用 as any，收口请用 as unknown as */\n// 同理 : any 也不行\nconst { all, any, not } = rule.when;';
    expect(countIn(stripComments(prose), METRICS[0].patterns)).toBe(0);
    expect(countIn(stripComments(prose), METRICS[2].patterns)).toBe(0);
    // 摘注释这件事本身要真的在起作用，否则上面两条是假绿
    expect(countIn(prose, METRICS[0].patterns)).toBeGreaterThan(0);
  });

  it('正控制：泛型头/尾槽与数组写法各算一处，不重复进账', () => {
    const count = (code: string) => countIn(code, METRICS[0].patterns);
    expect(count('const r: Record<string, any> = {};')).toBe(1);
    expect(count('const l: any[] = [];')).toBe(1);
    expect(count('const q = registerPlugin<any[]>(d);')).toBe(1);
    expect(count('const m: Map<any, string> = new Map();')).toBe(1);
    // 同一处只该数一次：`Record<string, any>` 的头/尾两条规则不能都命中
    expect(count('const r: Record<string, any> = {}, s = x as any;')).toBe(2);
  });
});
