/**
 * 派生投影守卫（HI-01 批次 E）
 *
 * 与 `layerBoundaries.spec.ts` / `lifecycleGuards.spec.ts` 同一类测试：断言不落在某个函数上，
 * 而落在「以后谁都不许这样写」上。
 *
 * HI-01 把「作品级观看记录」做成 `history` + `playbackProgress` 的**物化投影**（决策 W2）。
 * 物化就有被当成事实源的风险：一旦有人拿卡片去写事实、把卡片搬进备份、或绕过仓储直接开事务，
 * 投影就从「随时可重建的派生数据」变成第二份真相——而它没有迁移、没有导入、超上限还会静默裁卡
 * （`WORK_HISTORY_MAX`），坏起来是无声的。六条口径：
 *
 * 1. 投影仓储的引用面等集：只有投影服务写它，`resetAllData` 在同事务清账；
 * 2. 不许绕过仓储直接 `withTx([... 'workHistory' ...])`——绕过去就绕过了写穿闸门与超限淘汰；
 * 3. 消费面等集，且表现层只有历史页读投影（别处拿它当数据源就是把它当事实）；
 * 4. 投影不进备份面：`BackupFile` / `BackupImportReport` 里没有它，备份侧只许导入后重建；
 * 5. kv 重建标记登记在案但不进备份白名单；
 * 6. 生命周期接线：写穿一律排在事实写之后、高频落盘不 await、投影只能用快照形态回写事实、
 *    开机补建接在 PL-02 版本表补建之后、手动合并边表的每个写口都打掉投影、移除本地根走整表重建。
 *
 * 与前两个守卫同一规矩：每条都配**正控制**，防止正则退化成永真断言。扫描前一律摘注释，
 * 否则 `migrations.ts` 里「由 `workHistoryService.rebuild()` 建表」那句散文会假绿。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  BACKUP_KV_EXACT_KEYS,
  BACKUP_KV_PREFIXES,
  isBackupKvKey,
  KV_EXACT_KEYS,
  KV_KEY_HI_WORK_HISTORY_REBUILT,
} from '@/db/kvKeys';

// happy-dom 下 import.meta.url 不是 file: 协议，取进程工作目录（vitest 以仓库根启动）。
const ROOT = process.cwd();
const SRC = join(ROOT, 'src');

const PROJECTION_REPO = '@/db/repositories/workHistoryRepo';
const PROJECTION_SERVICE = '@/services/workHistoryService';
const PROJECTION_STORE = 'workHistory';

/** 规则 1：数据层的引用面。加人要说得出理由（写主 / 清空全部的同事务清账） */
const REPO_IMPORT_ALLOWLIST = ['src/services/settingsService.ts', 'src/services/workHistoryService.ts'];

/** 规则 2：直接开投影事务的模块。仓储自己 + 投影服务的三面写 + `resetAllData` */
const TX_SCOPE_ALLOWLIST = [
  'src/db/repositories/workHistoryRepo.ts',
  'src/services/settingsService.ts',
  'src/services/workHistoryService.ts',
];

/** 规则 3：服务以上的消费面。播放链路不在列——起播只认事实表，投影只服务那张卡 */
const SERVICE_CONSUMER_BASELINE = [
  'src/services/backupService.ts',
  'src/services/historyService.ts',
  'src/services/playbackProgressService.ts',
  'src/stores/bootstrap.ts',
  'src/stores/historyStore.ts',
  'src/views/HistoryView.vue',
];

/** 表现层口径（同 `layerBoundaries.spec.ts`：组合式函数也是表现层，搬文件不是后门） */
const PRESENTATION_SCOPE = /^src\/(views|components|composables)\//;

/** import 语句（含 `import type` 与多行子句）；组 2 = 模块路径 */
const IMPORT_STMT = /\bimport\s+([^;]*?)\s*from\s*['"]([^'"]+)['"]/g;
/** `withTx(['a', 'b'], ...)` 的 store 清单（跨行也一样收） */
const WITH_TX_STORES = /withTx\s*\(\s*\[([^\]]*)\]/g;
/** fire-and-forget 的写穿形态：`void touch…(` ——`await` 形态不算 */
const FIRE_AND_FORGET = /\bvoid\s+touch(?:HistoryRecord|VersionProgress)\s*\(/;

function rel(file: string): string {
  return relative(ROOT, file).split(sep).join('/');
}

function srcFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) srcFiles(full, out);
    else if (/\.(ts|vue)$/.test(entry)) out.push(rel(full));
  }
  return out.sort();
}

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

const files = srcFiles(SRC);
const cache = new Map<string, string>();

/** 去注释后的源码（多条规则复用同一批文件） */
function src(relPath: string): string {
  let text = cache.get(relPath);
  if (text === undefined) {
    text = stripComments(readFileSync(join(ROOT, relPath), 'utf8'));
    cache.set(relPath, text);
  }
  return text;
}

function importsModule(code: string, modulePath: string): boolean {
  for (const m of code.matchAll(IMPORT_STMT)) if (m[2] === modulePath) return true;
  return false;
}

function importersOf(modulePath: string, only?: (relPath: string) => boolean): string[] {
  const hits = new Set<string>();
  for (const relPath of files) {
    if (only && !only(relPath)) continue;
    if (importsModule(src(relPath), modulePath)) hits.add(relPath);
  }
  return [...hits].sort();
}

function opensTx(code: string, store: string): boolean {
  const quoted = new RegExp(`['"\`]${store}['"\`]`);
  for (const m of code.matchAll(WITH_TX_STORES)) if (quoted.test(m[1])) return true;
  return false;
}

function txScopes(store: string): string[] {
  const hits = new Set<string>();
  for (const relPath of files) if (opensTx(src(relPath), store)) hits.add(relPath);
  return [...hits].sort();
}

/** 从 `open` 处的 `{` 按配对截出整块（同 lifecycleGuards：按名字取体，不随行号漂移） */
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

/** 取成员方法 / 接口 / 对象的体：`async name(`、`function name(`、`name = {`、`interface Name` */
function bodyOf(text: string, signature: RegExp, label: string): string {
  const m = signature.exec(text);
  if (!m) throw new Error(`找不到 ${label}`);
  return braceBlock(text, text.indexOf('{', m.index));
}

function methodBody(text: string, name: string): string {
  return bodyOf(text, new RegExp(`(?:\\bfunction\\s+|\\basync\\s+)${name}\\s*\\(`), `${name}()`);
}

/** 事实写必须先于投影写：反排意味着「事实没落成，卡片先动了」 */
function factWrittenBeforeHook(body: string, fact: RegExp, hook: RegExp): boolean {
  const a = body.search(fact);
  const b = body.search(hook);
  return a >= 0 && b >= 0 && a < b;
}

function selfCatching(body: string): boolean {
  return /\btry\s*\{/.test(body) && /\bcatch\b/.test(body);
}

/** 抓「写了 kv 但没打掉投影」的成员方法：不写死方法名，新增写口自动纳入 */
function kvWritersMissingHook(objectText: string, objectName: string, hook: string): string[] {
  const object = bodyOf(objectText, new RegExp(`\\b${objectName}\\s*=\\s*\\{`), objectName);
  const bad: string[] = [];
  for (const m of object.matchAll(/\basync\s+(\w+)\s*\(/g)) {
    const body = braceBlock(object, object.indexOf('{', m.index));
    const writes = /kvRepo\s*\.\s*(?:set|delete)\s*\(/.test(body) || /Repo\s*\.\s*(?:clear|remove|save)\s*\(/.test(body);
    if (writes && !body.includes(hook)) bad.push(m[1]);
  }
  return bad;
}

describe('投影的数据层引用面（HI-01 决策 W2）', () => {
  it('扫到了源码文件（防目录移动后静默空跑）', () => {
    expect(files.length).toBeGreaterThan(300);
    expect(files).toContain('src/services/workHistoryService.ts');
  });

  it('只有投影服务与 resetAllData 引用投影仓储', () => {
    expect(importersOf(PROJECTION_REPO)).toEqual(REPO_IMPORT_ALLOWLIST);
  });

  it('只有白名单模块直接开投影事务（绕过仓储 = 绕过写穿闸门与超限淘汰）', () => {
    expect(txScopes(PROJECTION_STORE)).toEqual(TX_SCOPE_ALLOWLIST);
  });

  it('正控制：视图里人造的仓储 import 与直开事务都会被抓到', () => {
    const fake = [
      "import { workHistoryRepo } from '@/db/repositories/workHistoryRepo';",
      "const tx = withTx(['workHistory'], 'readwrite', fn);",
    ].join('\n');
    expect(importsModule(fake, PROJECTION_REPO)).toBe(true);
    expect(opensTx(fake, PROJECTION_STORE)).toBe(true);
    expect(opensTx("withTx(['history', 'playbackProgress'], 'readwrite', fn);", PROJECTION_STORE)).toBe(false);
  });
});

describe('投影的消费面（不得被当事实源引用）', () => {
  it('服务以上的引用面等集：没有播放链路、没有别的视图', () => {
    expect(importersOf(PROJECTION_SERVICE)).toEqual(SERVICE_CONSUMER_BASELINE);
  });

  it('表现层只有历史页读投影', () => {
    expect(importersOf(PROJECTION_SERVICE, (r) => PRESENTATION_SCOPE.test(r))).toEqual(['src/views/HistoryView.vue']);
  });

  it('正控制：注释里的散文不算引用（migrations 只提服务名，没 import）', () => {
    const commentOnly = '/** 由 `workHistoryService.rebuild()` 建一次 */\nconst x = 1;\n';
    expect(importsModule(stripComments(commentOnly), PROJECTION_SERVICE)).toBe(false);
    // 变更登记注释里确实写着这个名字：原文必须抓得到、去注释后必须归零，否则本守卫会假绿
    expect(readFileSync(join(SRC, 'db', 'migrations.ts'), 'utf8')).toContain('workHistoryService');
    expect(src('src/db/migrations.ts')).not.toContain('workHistoryService');
  });
});

describe('投影不进备份面（HI-01 决策 W2 + PL-02 决策 V4 同口径）', () => {
  /** B5（2026-12-21）：`BackupFile` / `BackupImportReport` 随类型契约拆进了下载备份域文件 */
  const types = src('src/types/backup.ts');
  const backup = src('src/services/backupService.ts');

  it('BackupFile 与 BackupImportReport 里都没有投影字段', () => {
    expect(bodyOf(types, /\binterface\s+BackupFile\s*\{/, 'BackupFile')).not.toContain(PROJECTION_STORE);
    expect(bodyOf(types, /\binterface\s+BackupImportReport\s*\{/, 'BackupImportReport')).not.toContain(PROJECTION_STORE);
  });

  it('备份侧不引用投影仓储，只在导入完成后强制重建一次', () => {
    expect(backup).not.toContain('workHistoryRepo');
    expect(backup).toMatch(/rebuildWorkHistory\(\s*\{\s*force:\s*true\s*\}\s*\)/);
  });

  it('重建标记已登记键位，但不进备份白名单', () => {
    expect(KV_EXACT_KEYS).toContain(KV_KEY_HI_WORK_HISTORY_REBUILT);
    expect(BACKUP_KV_EXACT_KEYS).not.toContain(KV_KEY_HI_WORK_HISTORY_REBUILT);
    expect(BACKUP_KV_PREFIXES.some((prefix) => KV_KEY_HI_WORK_HISTORY_REBUILT.startsWith(prefix))).toBe(false);
    expect(isBackupKvKey(KV_KEY_HI_WORK_HISTORY_REBUILT)).toBe(false);
  });

  it('正控制：同一套扫描抓得到 v15 那张事实表，白名单也不是永真判否', () => {
    expect(bodyOf(types, /\binterface\s+BackupFile\s*\{/, 'BackupFile')).toContain('playbackProgress');
    expect(backup).toContain('playbackProgressRepo');
    expect(isBackupKvKey('import-records')).toBe(true);
  });
});

describe('写穿的方向与时序（HI-01 决策 W2/W4 + U7）', () => {
  const history = src('src/services/historyService.ts');

  it('四个入口都以事实写为先：投影绝不领先于真相', () => {
    // HI-03 批次 A 把落盘搬进 `saveProgressWithOutcome`（`saveProgress` 只剩一行转发），
    // 事实写也换成带陈旧闸门的 `saveGuarded`——守卫跟着盯真正写库的那个方法体，否则量的是空壳。
    const save = methodBody(history, 'saveProgressWithOutcome');
    expect(factWrittenBeforeHook(save, /historyRepo\.saveGuarded\(/, /touchHistoryRecord\(/)).toBe(true);
    expect(factWrittenBeforeHook(methodBody(history, 'restore'), /historyRepo\.save\(/, /touchHistoryRecord\(/)).toBe(true);
    expect(factWrittenBeforeHook(methodBody(history, 'remove'), /historyRepo\.remove\(/, /dropHistoryRecord\(/)).toBe(true);
    expect(factWrittenBeforeHook(methodBody(history, 'clear'), /historyRepo\.clear\(/, /clearAllWorks\(/)).toBe(true);
  });

  it('高频落盘那一路不 await 投影（每 10s 一次的写不能带上投影的耗时与失败）', () => {
    expect(FIRE_AND_FORGET.test(methodBody(history, 'saveProgressWithOutcome'))).toBe(true);
    expect(FIRE_AND_FORGET.test(src('src/services/playbackProgressService.ts'))).toBe(true);
  });

  it('投影服务只能用快照形态回写事实，不许造新事实行', () => {
    const service = src('src/services/workHistoryService.ts');
    const banned = [
      /\bhistoryRepo\s*\.\s*save\s*\(/,
      /\bhistoryRepo\s*\.\s*remove\s*\(/,
      /\bplaybackProgressRepo\s*\.\s*save\s*\(/,
      /\bplaybackProgressRepo\s*\.\s*putGuarded\s*\(/,
    ];
    expect(banned.filter((re) => re.test(service))).toEqual([]);
    // 允许的那一面：撤销整组写回用的批量快照
    expect(service).toContain('historyRepo.saveMany(');
    expect(service).toContain('historyRepo.removeMany(');
  });

  it('正控制：反排、漏写、await 形态都会被判违规', () => {
    const reversed = 'await touchHistoryRecord(record); await historyRepo.saveGuarded(record, 1);';
    const missing = 'await historyRepo.saveGuarded(record, 1);';
    const correct = 'await historyRepo.saveGuarded(record, 1); void touchHistoryRecord(record);';
    const fact = /historyRepo\.saveGuarded\(/;
    const hook = /touchHistoryRecord\(/;
    const ordered = [reversed, missing, correct].map((b) => factWrittenBeforeHook(b, fact, hook));
    expect(ordered).toEqual([false, false, true]);
    expect(FIRE_AND_FORGET.test('await touchHistoryRecord(record);')).toBe(false);
    // 同一段合成块换成闸门之前的 `save(`：抓不到 = 正则盯的确实是规则说的那个写口，不是宽匹配
    expect(factWrittenBeforeHook(correct.replace('saveGuarded', 'save'), fact, hook)).toBe(false);

    const single = /\bhistoryRepo\s*\.\s*save\s*\(/;
    expect(single.test('await historyRepo.save(record);')).toBe(true);
    expect(single.test('await historyRepo.saveMany(rows, tx);')).toBe(false);
  });
});

describe('投影的生命周期接线（HI-01 批次 C/D/E）', () => {
  it('开机补建排在 PL-02 版本表补建之后，且整条不 await 首屏', () => {
    const main = src('src/main.ts');
    const lines = main.split('\n').map((l) => l.trim()).filter((l) =>
      l.includes('initPlaybackProgressProjection') && l.includes('initWorkHistoryProjection'),
    );
    expect(lines).toHaveLength(1);
    expect(lines[0].startsWith('void ')).toBe(true);
    expect(lines[0]).toContain('.then(');
    expect(lines[0].indexOf('initPlaybackProgressProjection')).toBeLessThan(lines[0].indexOf('initWorkHistoryProjection'));
  });

  it('启动包装自捕异常：补建失败不许 reject 到 boot 链上', () => {
    const bootstrap = src('src/stores/bootstrap.ts');
    expect(selfCatching(methodBody(bootstrap, 'initWorkHistoryProjection'))).toBe(true);
    expect(selfCatching(methodBody(bootstrap, 'initPlaybackProgressProjection'))).toBe(true);
  });

  it('手动合并边表的每个写口都打掉投影（决策 W1 的聚合键吃这张表）', () => {
    expect(kvWritersMissingHook(src('src/services/mediaMerge.ts'), 'mediaMergeService', 'invalidateWorkProjection()')).toEqual([]);
  });

  it('移除根走整表强制重建而不是按根点删卡片（一部作品可以挂在多个根上）', () => {
    const scan = src('src/services/localScanService.ts');
    const purge = methodBody(scan, 'purgeRoot');
    expect(purge).toContain("import('@/services/workHistoryService')");
    expect(purge).toMatch(/rebuild\(\s*\{\s*force:\s*true\s*\}\s*\)/);
    expect(purge).not.toMatch(/withTx\(\s*\[[^\]]*'workHistory'/);
  });

  it('正控制：反序的补建链、无 try 的包装、漏挂钩子的写口都判违规', () => {
    const reversed = 'void initWorkHistoryProjection().then(initPlaybackProgressProjection);';
    expect(reversed.indexOf('initPlaybackProgressProjection') < reversed.indexOf('initWorkHistoryProjection')).toBe(false);
    expect(selfCatching('const report = await rebuild();')).toBe(false);

    const fake = [
      'export const mediaMergeService = {',
      '  async writeOnly(): Promise<void> { await kvRepo.set(k, v); },',
      '  async writeAndInvalidate(): Promise<void> { await kvRepo.delete(k); invalidateWorkProjection(); },',
      '};',
    ].join('\n');
    expect(kvWritersMissingHook(fake, 'mediaMergeService', 'invalidateWorkProjection()')).toEqual(['writeOnly']);
  });
});
