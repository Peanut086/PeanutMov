/**
 * 格式化卫生门禁（EXT-06 验收 P2-12 的收口断言）
 *
 * 来源：第 2 轮验收在 `reminderService.ts:89` 抓到「块注释收尾符与下一个函数名粘连在同一行」，
 * 在 `EpgView.vue:257` 抓到「分号后空了 4 格再接 const」——两处都是删换行留下的痕迹，会让
 * 下一个函数直接被吞进注释里。代码已修（见验收报告 P2-12），但当时没有任何机器断言能防止
 * 同类问题再出现，本文件补的就是这道门。扫描器本身在 `scripts/format-check.mjs`。
 *
 * 为什么不用 prettier：仓库无 prettier 依赖，441 个 src 文件按既有风格书写，直接上 --check
 * 要么一次性把绝大多数文件判红（逼出一个覆盖全仓的 reformat 提交，与并行会话的改动正面冲突、
 * 打穿 git blame），要么把规则放宽成永真断言。所以这里只锁「该换行没换行」这一类可判定缺陷，
 * 空白类（行尾空格、制表符缩进、缺末尾换行、连续空行）只报告不拦红——清它们属于批量重排。
 *
 * 口径边界（有意不判，各配一条负控制防扫描器退化成一见符号就报）：
 * 单空格并列语句是风格不是缺陷；对象/类型字面量的对齐分号不算合并；
 * 以星号斜杠收尾的正则字面量不是块注释粘连；字符串、模板串、注释内部不参与判定。
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  BLOCKING_RULES,
  ROOT as SCRIPT_ROOT,
  scanFile,
  scanText,
  walk,
  type FormatFinding,
  type FormatRule,
} from '../../scripts/format-check.mjs';

// happy-dom 下 import.meta.url 不是 file: 协议，脚本自己的 ROOT 会退回 process.cwd()；
// 这里显式对齐，避免「脚本扫 a 目录、测试断言 b 目录」两套口径。
const ROOT = process.cwd();
const TAB = String.fromCharCode(9);

/** 取一段文本命中的去重规则名，便于断言「只报该报的那条」 */
function rules(text: string): FormatRule[] {
  return [...new Set(scanText(text).map((f) => f.rule))];
}

/** 只看会拦红的合并行类 finding */
function blocking(findings: FormatFinding[]): FormatFinding[] {
  return findings.filter((f) => BLOCKING_RULES.has(f.rule));
}

describe('规则本身：人造违规必须转红', () => {
  it('MERGED_COMMENT：块注释收尾符后紧跟标识符', () => {
    expect(rules('/** 原生排期（失败不抛） */async function scheduleNative() {\n')).toContain('MERGED_COMMENT');
    // 同一段内容补回换行后转绿——证明红的是「粘连」，不是「存在块注释」
    expect(rules('/** 原生排期（失败不抛） */\nasync function scheduleNative() {\n')).not.toContain('MERGED_COMMENT');
  });

  it('MERGED_STMT：分号后 2+ 空格再接语句关键字', () => {
    expect(rules('  const list = channelsWithExtrasOf(record);    const channel = list[0];\n')).toContain('MERGED_STMT');
    expect(rules('  const list = f(record);\n  const channel = list[0];\n')).not.toContain('MERGED_STMT');
  });

  it('MERGED_BLOCK：花括号后 2+ 空格再接语句关键字（整块被压平）', () => {
    expect(rules('function f() {    const a = 1;\n}\n')).toContain('MERGED_BLOCK');
    expect(rules('if (a) { return 1; }\n')).not.toContain('MERGED_BLOCK');
    expect(rules('function f() {\n  const a = 1;\n}\n')).not.toContain('MERGED_BLOCK');
  });

  it('空白类：行尾空白、制表符缩进、缺末尾换行、连续空行各自独立生效', () => {
    expect(rules('const x = 1;   \n')).toContain('TRAILING_WS');
    expect(rules(`${TAB}if (a) return;\n`)).toContain('TAB_INDENT');
    expect(rules('const x = 1;')).toContain('MISSING_EOF');
    expect(rules('const a = 1;\n\n\n\nconst b = 2;\n')).toContain('MULTI_BLANK');
    // 反向：干净文本一条都不报
    expect(rules('const x = 1;\n')).toEqual([]);
  });

  it('一条违规行只报对应规则，不连带污染其它规则', () => {
    expect(rules('/** x */async function f() {\n')).toEqual(['MERGED_COMMENT']);
  });
});

describe('负控制：已知会被朴素正则误伤的写法必须保持绿', () => {
  it('以星号斜杠收尾的正则字面量不是块注释粘连', () => {
    expect(rules('  const TOKEN_RE = /([?&](?:token|api_key|password)=)[^&#]*/g;\n')).toEqual([]);
  });

  it('类型里的行内注释不粘连、不误报', () => {
    expect(rules('export type Extras = Record<string /* channel url */, LiveChannelExtras>;\n')).toEqual([]);
  });

  it('对象/类型字面量里的对齐分号不是合并语句', () => {
    expect(rules("  indexes: { 'by-updated': number;  'by-source': string;  'by-media': string };\n")).toEqual([]);
  });

  it('模板串与注释内部不参与判定', () => {
    expect(rules('  const s = `a;    const b = 1;`;\n')).toEqual([]);
    expect(rules('  // 见 md5(`${tvid}_60_${页号}`) 的拼接\n')).toEqual([]);
    expect(rules('  /* 说明：a();    return b; 这类写法不要 */\n')).toEqual([]);
  });

  it('单空格并列语句属风格而非缺陷，本门禁明确不管', () => {
    expect(rules('  const a = 1; const b = 2;\n')).toEqual([]);
  });

  it('跨行块注释正常收尾不误报', () => {
    const text = ['/**', ' * 多行说明', ' */', 'function f() {', '  return 1;', '}', ''].join('\n');
    expect(rules(text)).toEqual([]);
  });
});

describe('全仓扫描：src 与 tests 无合并行缺陷', () => {
  const files = [...walk(join(ROOT, 'src')), ...walk(join(ROOT, 'tests'))].sort();

  it('扫到了预期规模的源码文件（防止目录取错导致永真）', () => {
    expect(SCRIPT_ROOT).toBe(ROOT);
    expect(files.length).toBeGreaterThan(800);
    expect(files.some((f) => f.endsWith('App.vue'))).toBe(true);
  });

  it('合并行类缺陷为 0（空白类只报告，不在这条断言里）', () => {
    const hits = files
      .flatMap((f) => blocking(scanFile(f)))
      .map((x) => `${x.file}:${x.line} [${x.rule}] ${x.detail}`);
    expect(hits).toEqual([]);
  });

  it('P2-12 两处原文件与本轮新抓到的三处都在扫描范围内', () => {
    const rel = files.map((f) => relative(ROOT, f).split(sep).join('/'));
    expect(rel).toContain('src/services/reminderService.ts');
    expect(rel).toContain('src/views/EpgView.vue');
    expect(rel).toContain('src/services/backupService.ts');
    expect(rel).toContain('src/services/healthService.ts');
    expect(rel).toContain('tests/unit/skipProjection.spec.ts');
  });
});

interface CliResult {
  status: number | null;
  out: string;
}

/** 以子进程跑一次 CLI（只读仓库，不写文件；写路径的单测一律在临时目录里做） */
function runCli(args: string[]): CliResult {
  const r = spawnSync(process.execPath, [join(ROOT, 'scripts', 'format-check.mjs'), ...args], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

describe('CLI 退出码：CI 那一步真的会拦红', () => {
  it('仓库当前状态：默认档 exit 0（合并行缺陷为 0）', () => {
    const r = runCli([]);
    expect(r.out).toContain('合并行缺陷');
    expect(r.status).toBe(0);
  });

  it('人造合并行 → exit 1 并指名规则；目标目录不存在 → exit 2', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fmt-gate-'));
    try {
      const bad = join(dir, 'bad.ts');
      writeFileSync(bad, 'function f(a) { const x = g(a);    const y = x[0];\n  return y;\n}\n');
      const r = runCli([dir]);
      expect(r.status, r.out).toBe(1);
      expect(r.out).toContain('MERGED_STMT');
      expect(r.out).toContain('bad.ts:1');
      expect(runCli([join(dir, 'nope')]).status).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--fix 只动空白类，绝不自动改合并行', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fmt-fix-'));
    try {
      const messy = join(dir, 'messy.ts');
      writeFileSync(messy, 'const a = 1;   \nfunction f(x) {    return x;\n}', 'utf8');
      expect(runCli([dir]).status).toBe(1);
      const fixed = runCli(['--fix', dir]);
      expect(fixed.status, fixed.out).toBe(1);
      const text = readFileSync(messy, 'utf8');
      // 行尾空格清掉、末尾补了换行；但 MERGED_BLOCK 要人判断换在哪，脚本不擅自动手
      expect(text).toBe('const a = 1;\nfunction f(x) {    return x;\n}\n');
      expect(fixed.out).toContain('MERGED_BLOCK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
