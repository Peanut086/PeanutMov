#!/usr/bin/env node
// 格式化卫生门禁（零依赖，替代全仓 prettier 重排）。
//
// 为什么不是 prettier：本仓库没有 prettier 依赖，447 个 src 文件按既有风格书写，
// 引入后跑 `--check` 会把绝大多数文件判红——要么产生覆盖全仓的 reformat diff（与
// 并行会话的改动正面冲突、打穿 git blame），要么把规则调成永远绿的宽松档。两种都
// 没有意义。本门禁只锁 EXT-06 验收 P2-12 真实出现过的那类缺陷：该换行的地方没换行。
//
// 规则：
//   MERGED_COMMENT  块注释结束后紧跟标识符（`*/async function f(`）
//   MERGED_STMT     `;` 后跟 2 个以上空格再接语句关键字（两条语句挤在一行）
//   MERGED_BLOCK    `{` 或 `}` 后跟 2 个以上空格再接语句关键字（整块被压平到一行）
//   TAB_INDENT      行首缩进出现制表符（全仓用空格缩进）
//   TRAILING_WS     行尾空白
//   MISSING_EOF     文件末尾缺换行
//   MULTI_BLANK     连续 3 行以上空行（文件收尾留白不计）
//
// 用法：
//   node scripts/format-check.mjs                    检查 src 与 tests
//   node scripts/format-check.mjs --stats            只报每条规则命中数
//   node scripts/format-check.mjs --only=MERGED_STMT 只看指定规则
//   node scripts/format-check.mjs --fix              只自动修空白类（见 main 里的说明）
// 退出码：0 = 无合并行缺陷；1 = 有合并行缺陷；2 = 目标目录不存在（防路径写错时静默扫 0 个文件）。
// 空白类（TRAILING_WS / TAB_INDENT /
// MISSING_EOF / MULTI_BLANK）默认只报告不拦红——2026-12-02 实测 src+tests 共 42 处
// （MISSING_EOF 31、TRAILING_WS 11），一次性清完属于「自动格式化」范畴（本仓明确不做批量
// 重排），加 --strict 才连空白类一起判红，供你想要专门发一版卫生清理时使用。

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

// happy-dom（vitest 默认环境）下 import.meta.url 不是 file: 协议，fileURLToPath 会抛；
// 被测试以模块方式引入时退回进程工作目录（vitest 以仓库根启动），CLI 直跑时仍取脚本上级。
function resolveRoot() {
  try {
    return fileURLToPath(new URL('..', import.meta.url));
  } catch {
    return process.cwd();
  }
}
export const ROOT = resolveRoot();
export const DEFAULT_TARGETS = ['src', 'tests'];
export const EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.vue', '.css', '.scss']);
const SKIP_DIRS = new Set(['node_modules', 'dist', 'android', '.qoder', 'coverage', '.vite']);
const STMT_KEYWORDS = ['const', 'let', 'var', 'function', 'async', 'return', 'if', 'for', 'while', 'do', 'switch', 'try', 'throw', 'export', 'import', 'class', 'await', 'yield'];
const WORD_START = /[A-Za-z_$]/;
// 正则字面量起点判定：前一个有效字符是运算符/开括号，或前一个词是这些关键字。
const REGEX_PREV_CHARS = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '~', '^', '<', '>', '~']);
const REGEX_PREV_WORDS = new Set(['return', 'typeof', 'case', 'in', 'of', 'new', 'delete', 'void', 'do', 'else', 'yield', 'await', 'instanceof']);

export function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (!SKIP_DIRS.has(entry)) walk(full, out);
    } else if (EXTENSIONS.has('.' + entry.split('.').pop())) {
      out.push(full);
    }
  }
  return out;
}

function isWord(ch) {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

/**
 * 把一行之外的上下文带进来（是否处于块注释 / 模板串中），返回：
 *   code   —— 去掉字符串、模板、正则、注释内容后的"可判定代码骨架"（等长，用空格占位）
 *   afterBlockComment —— 本行内每个块注释闭合处的下标列表
 */
function scanLine(raw, state) {
  const out = new Array(raw.length).fill(' ');
  let prevSig = '';
  let prevWord = '';
  let wordBuf = '';

  const commitWord = () => {
    if (wordBuf) prevWord = wordBuf;
    wordBuf = '';
  };

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];

    if (state.inBlock) {
      if (ch === '*' && raw[i + 1] === '/') {
        state.inBlock = false;
        state.blockEnds.push(i);
        i += 1;
        continue;
      }
      continue;
    }
    if (state.inLine) continue; // 行注释：本行剩余都不参与判定
    if (state.inString) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === state.inString) state.inString = '';
      continue;
    }
    if (state.inRegex) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === '[') { state.inRegexClass = true; continue; }
      if (ch === '/' && !state.inRegexClass) state.inRegex = false;
      continue;
    }
    if (state.inTemplate) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === '`') state.inTemplate = false;
      continue;
    }

    if (ch === '/' && raw[i + 1] === '*') { state.inBlock = true; i += 1; commitWord(); continue; }
    if (ch === '/' && raw[i + 1] === '/') { state.inLine = true; commitWord(); continue; }
    if (ch === '"' || ch === "'") { state.inString = ch; commitWord(); continue; }
    if (ch === '`') { state.inTemplate = '`'; commitWord(); continue; }
    if (ch === '/') {
      const looksLikeRegex = prevSig === '' || REGEX_PREV_CHARS.has(prevSig) || REGEX_PREV_WORDS.has(prevWord) || /(?:^|[\s(,=:!&|?{};+\-*/%~^<>])$/.test(raw.slice(0, i));
      if (looksLikeRegex) { state.inRegex = true; state.inRegexClass = false; commitWord(); continue; }
    }

    if (!/\s/.test(ch)) { prevSig = ch; commitWord(); }
    if (/[A-Za-z0-9_$]/.test(ch)) wordBuf += ch;
    else commitWord();
    out[i] = ch;
  }
  if (state.inLine) state.inLine = false; // 行注释到本行结束
  return out.join('');
}

/** 单行判定：返回 finding 列表（不含文件与行号，由调用方补）。 */
export function checkLine(raw, state) {
  const findings = [];
  const code = scanLine(raw, state);

  // MERGED_COMMENT：块注释闭合处紧跟标识符
  for (const end of state.blockEnds) {
    const next = code[end + 2];
    if (next !== undefined && WORD_START.test(next)) {
      findings.push({ rule: 'MERGED_COMMENT', detail: '块注释与代码粘连在同一行', lineText: raw.trim().slice(0, 70) });
    }
  }
  // MERGED_STMT / MERGED_BLOCK：语句结束符或块边界后跟 2 个以上空格再接语句关键字。
  // `;` 后是"两条语句挤一行"，`{`/`}` 后是"整块被压平到一行"——两者都是删掉换行后
  // 留下的空格痕迹（P2-12 的两处实例分属这两类）。
  for (let i = 0; i < code.length; i += 1) {
    const at = code[i];
    if (at !== ';' && at !== '{' && at !== '}') continue;
    let j = i + 1;
    let spaces = 0;
    while (code[j] === ' ' || code[j] === String.fromCharCode(9)) { j += 1; spaces += 1; }
    if (spaces < 2) continue;
    const rest = code.slice(j);
    const kw = STMT_KEYWORDS.find((k) => rest.startsWith(k) && !isWord(code[j + k.length]));
    if (!kw) continue;
    findings.push({
      rule: at === ';' ? 'MERGED_STMT' : 'MERGED_BLOCK',
      detail: `${at} 后接 ${spaces} 空格再写 ${rest.slice(0, kw.length)}（应换行）`,
      lineText: raw.trim().slice(0, 70),
    });
  }
  // 空白类规则直接看原文
  if (/[ \t]+$/.test(raw)) findings.push({ rule: 'TRAILING_WS', detail: '行尾空白', lineText: raw.trim().slice(0, 70) });
  if (/^[ \t]*\t/.test(raw)) findings.push({ rule: 'TAB_INDENT', detail: '行首缩进含制表符', lineText: raw.trim().slice(0, 70) });
  return findings;
}

export function newState() {
  return { inBlock: false, inLine: false, inString: '', inTemplate: false, inRegex: false, inRegexClass: false, blockEnds: [] };
}

export function scanText(text) {
  const findings = [];
  const lines = text.split('\n');
  const state = newState();
  // 空行规则只在「后面还有真内容」时成立，否则就是文件收尾留白（不算缺陷）。
  let lastContent = -1;
  for (let i = 0; i < lines.length; i += 1) if (lines[i].trim() !== '') lastContent = i;
  let blankRun = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i].replace(/\r$/, '');
    state.blockEnds = [];
    for (const f of checkLine(raw, state)) findings.push({ ...f, line: i + 1 });
    if (raw.trim() === '') {
      blankRun += 1;
      if (blankRun === 3 && i < lastContent) findings.push({ rule: 'MULTI_BLANK', detail: '连续 3 行以上空行', line: i + 1, lineText: '' });
    } else blankRun = 0;
  }
  if (text.length > 0 && !text.endsWith('\n')) findings.push({ rule: 'MISSING_EOF', detail: '文件末尾缺换行', line: lines.length, lineText: '' });
  return findings;
}

export function scanFile(path) {
  const rel = relative(ROOT, path).split('\\').join(posix.sep);
  return scanText(readFileSync(path, 'utf8')).map((f) => ({ ...f, file: rel }));
}

export const BLOCKING_RULES = new Set(['MERGED_COMMENT', 'MERGED_STMT', 'MERGED_BLOCK']);
export const WHITESPACE_RULES = new Set(['TRAILING_WS', 'TAB_INDENT', 'MISSING_EOF', 'MULTI_BLANK']);

function main() {
  const args = process.argv.slice(2);
  const stats = args.includes('--stats');
  const fix = args.includes('--fix');
  const strict = args.includes('--strict');
  const onlyArg = args.find((a) => a.startsWith('--only='));
  const only = onlyArg ? new Set(onlyArg.slice(7).split(',')) : null;
  const targets = args.filter((a) => !a.startsWith('--'));
  // 绝对路径原样使用，相对路径按仓库根解析——否则 join 会把 "C:\tmp\x" 拼到 ROOT 后面。
  const roots = (targets.length ? targets : DEFAULT_TARGETS).map((t) => (isAbsolute(t) ? t : join(ROOT, t)));

  let files = [];
  for (const r of roots) {
    if (!existsSync(r)) {
      console.error(`目录不存在：${r}`);
      process.exit(2);
    }
    files = files.concat(walk(r, []));
  }
  files.sort();

  if (fix) {
    // 只自动修空白类（TRAILING_WS / MISSING_EOF）：这两种是纯字节删除/追加，
    // 不改变任何语法结构。MERGED_* 要人工判断换在哪里，绝不自动动手。
    let touched = 0;
    let stripped = 0;
    let eofAdded = 0;
    for (const path of files) {
      const before = readFileSync(path, 'utf8');
      const found = scanText(before);
      const ws = found.filter((f) => f.rule === 'TRAILING_WS');
      const eof = found.filter((f) => f.rule === 'MISSING_EOF');
      if (ws.length === 0 && eof.length === 0) continue;
      let after = before.split('\n').map((l) => l.replace(/[ \t]+$/, '')).join('\n');
      if (after.length > 0 && !after.endsWith('\n')) after += '\n';
      writeFileSync(path, after, 'utf8');
      touched += 1;
      stripped += ws.length;
      eofAdded += eof.length;
    }
    console.log(`fixed ${touched} files: ${stripped} 行尾空白, ${eofAdded} 补末尾换行`);
    const rest = [];
    for (const path of files) rest.push(...scanFile(path));
    console.log(rest.length === 0 ? '剩余违规：0' : `剩余违规：${rest.length}（需人工处理）`);
    for (const x of rest.slice(0, 20)) console.log(`  ${x.file}:${x.line} [${x.rule}] ${x.detail}`);
    process.exit(rest.length > 0 ? 1 : 0);
  }

  const findings = [];
  for (const f of files) {
    for (const hit of scanFile(f)) if (!only || only.has(hit.rule)) findings.push(hit);
  }

  const byRule = new Map();
  for (const x of findings) byRule.set(x.rule, (byRule.get(x.rule) ?? 0) + 1);

  if (stats) {
    console.log(`scanned ${files.length} files`);
    for (const [rule, n] of [...byRule.entries()].sort((a, b) => b[1] - a[1])) console.log(`  ${rule.padEnd(16)} ${n}`);
    if (findings.length === 0) console.log('  clean');
    return;
  }

  const blocking = findings.filter((x) => BLOCKING_RULES.has(x.rule));
  const soft = findings.filter((x) => WHITESPACE_RULES.has(x.rule));
  const failed = strict ? findings : blocking;

  for (const x of blocking) console.log(`${x.file}:${x.line} [${x.rule}] ${x.detail}${x.lineText ? ' :: ' + x.lineText : ''}`);
  if (soft.length > 0) {
    console.log(`\n提示（不拦红，加 --strict 才判红）：空白类 ${soft.length} 处`);
    for (const x of soft.slice(0, 8)) console.log(`  ${x.file}:${x.line} [${x.rule}]`);
    if (soft.length > 8) console.log(`  …另 ${soft.length - 8} 处，跑 --stats 看总数`);
  }
  console.log(`\n${files.length} files scanned, ${blocking.length} 合并行缺陷, ${soft.length} 空白提示 (${[...byRule.entries()].map(([k, v]) => k + '=' + v).join(', ') || 'clean'})`);
  if (failed.length > 0) console.log('修复：把该行按语义补回换行（逐处手改，不做批量重排）。');
  process.exit(failed.length > 0 ? 1 : 0);
}

// 被 vitest 以模块方式引入时不执行 CLI。
if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('scripts/format-check.mjs')) main();
