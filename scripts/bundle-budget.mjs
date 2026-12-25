/**
 * 包体积预算门（A2）
 *
 * 只盯两个数，因为它们各自对应一种会真实发生的退化：
 * - 入口 chunk（`dist/index.html` 里 `<script type=module>` 指向的那个）：首屏同步下载量，
 *   把公共代码塞进入口、或某个大依赖被静态 import，都只会让它变大；
 * - `dist/assets` 全量 JS + CSS：装进 APK 的 web 资源总量，反映"整包越来越沉"。
 *
 * 阈值写死在本文件常量里，超了直接 exit 1。要放宽就改常量并随 PR 一起评审——
 * 不读环境变量、不读远端配置，避免门槛被人随手调没。
 *
 * 用法：
 *   node scripts/bundle-budget.mjs            # 校验（CI 用）
 *   node scripts/bundle-budget.mjs --write    # 用当前 dist 重写阈值常量（有意变大后执行）
 */
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 入口 chunk 基线（字节），× TOLERANCE 为上限。刷新自 2026-12-21 的 `npm run build:only`（12-25 实测 783,234 仍在 5% 内，刻意不抬，余 11.7KB 给下一入口改动当闸）*/
const ENTRY_BASELINE_BYTES = 757115;
/** dist/assets 全量 JS + CSS 基线（字节）。12-25 记账：F01–F10 新增 33 个 chunk 268,863 B +
 *  既有 chunk 长大 112,362 B（入口 26,122 / PlayerView 18,251 / HealthCenterView 16,052 /
 *  backupParse.worker 8,038）− 缩小 12,564 B。hls / decompress / vue 逐字节未变，无意外静态引入 */
const TOTAL_BASELINE_BYTES = 4277782;
/** 允许的涨幅：5%。低于噪声又足以拦住"顺手加个库" */
const TOLERANCE = 1.05;

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const assetsDir = join(root, 'dist', 'assets');
const htmlPath = join(root, 'dist', 'index.html');

function fail(message) {
  console.error(`\n[bundle-budget] ${message}`);
  process.exit(1);
}

/** 从 index.html 取入口 chunk 名（不猜 hash，也不假设只有一个 script） */
function entryChunkName() {
  let html;
  try {
    html = readFileSync(htmlPath, 'utf-8');
  } catch {
    fail(`找不到 ${htmlPath}，先跑 npm run build`);
  }
  const matches = [...html.matchAll(/<script[^>]+src="\/assets\/([^"]+\.js)"/g)];
  if (matches.length === 0) fail('dist/index.html 里没有找到 /assets/*.js 入口脚本');
  return matches[0][1];
}

function measure() {
  let files;
  try {
    files = readdirSync(assetsDir);
  } catch {
    fail(`找不到 ${assetsDir}，先跑 npm run build`);
  }
  const js = files.filter((name) => name.endsWith('.js'));
  const css = files.filter((name) => name.endsWith('.css'));
  const sizeOf = (name) => statSync(join(assetsDir, name)).size;
  const sum = (names) => names.reduce((total, name) => total + sizeOf(name), 0);
  const entry = entryChunkName();
  const entryBytes = sizeOf(entry);
  // 大文件榜：超阈值时得一眼看出是谁涨了，不必再跑一遍 analyze
  const top = [...js, ...css]
    .map((name) => ({ name, bytes: sizeOf(name) }))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 8);
  return { entry, entryBytes, jsBytes: sum(js), cssBytes: sum(css), totalBytes: sum(js) + sum(css), top };
}

const measured = measure();
const write = process.argv.includes('--write');
const limits = {
  entry: Math.round(ENTRY_BASELINE_BYTES * TOLERANCE),
  total: Math.round(TOTAL_BASELINE_BYTES * TOLERANCE),
};

console.log('[bundle-budget] dist/assets 度量');
console.log(`  入口 ${measured.entry}：${measured.entryBytes.toLocaleString()} B（基线 ${ENTRY_BASELINE_BYTES.toLocaleString()}，上限 ${limits.entry.toLocaleString()}）`);
console.log(`  JS ${measured.jsBytes.toLocaleString()} B + CSS ${measured.cssBytes.toLocaleString()} B = ${measured.totalBytes.toLocaleString()} B（上限 ${limits.total.toLocaleString()}）`);
for (const item of measured.top) {
  console.log(`    ${(item.bytes / 1024).toFixed(1).padStart(8)} KB  ${item.name}`);
}

if (write) {
  const scriptPath = fileURLToPath(import.meta.url);
  const source = readFileSync(scriptPath, 'utf-8');
  const next = source
    .replace(/const ENTRY_BASELINE_BYTES = \d+;/, `const ENTRY_BASELINE_BYTES = ${measured.entryBytes};`)
    .replace(/const TOTAL_BASELINE_BYTES = \d+;/, `const TOTAL_BASELINE_BYTES = ${measured.totalBytes};`)
    // 只替换行内注释正文，保留收尾的 `*/`（否则 --write 会把常量注释变成未闭合块注释）
    .replace(/刷新自 [^\n]*?\*\//, `刷新自 ${new Date().toISOString().slice(0, 10)} 的 \`npm run build:only\` */`);
  if (!/const ENTRY_BASELINE_BYTES = \d+;/.test(next) || !/const TOTAL_BASELINE_BYTES = \d+;/.test(next)) {
    fail('--write 未匹配到阈值常量（脚本结构变了，请手动更新）');
  }
  if (next === source) {
    console.log('[bundle-budget] 阈值已是当前 dist 的值，无需改写');
    process.exit(0);
  }
  writeFileSync(scriptPath, next, 'utf-8');
  console.log('[bundle-budget] 阈值常量已按当前 dist 重写');
  process.exit(0);
}

const over = [];
if (measured.entryBytes > limits.entry) {
  over.push(`入口 chunk ${measured.entry} 超出预算 ${(measured.entryBytes - limits.entry).toLocaleString()} B`);
}
if (measured.totalBytes > limits.total) {
  over.push(`资源总量超出预算 ${(measured.totalBytes - limits.total).toLocaleString()} B`);
}
if (over.length > 0) {
  console.error('\n[bundle-budget] 体积预算超标：');
  for (const line of over) console.error(`  - ${line}`);
  console.error('\n先确认增长是否必要（新增依赖 / 静态引入大模块）；确属必要再执行');
  console.error('  node scripts/bundle-budget.mjs --write');
  console.error('并把改动连同原因一起提交，让阈值变化进 PR 视野。');
  process.exit(1);
}

console.log('[bundle-budget] 通过');
