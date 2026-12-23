/**
 * 备份重关联守卫（BK-02 批次 F）
 *
 * 与前几批的 `layerBoundaries` / `progressWriteGuards` / `lifecycleGuards` 同一类测试：
 * 断言不落在某个函数上，而落在「以后谁都不许这样改」上。BK-02 有三条**回归即失效**的口径，
 * 代码看起来照样跑得通、语义却已经丢了：
 *
 * 1. **导出文档不许带本机身份**（决策 U1/U7）。备份的可移植性全靠便携键
 *    （`rootIndex` + `relativePath` 算出来的 `fileKey` / `workKey`）；一旦文档里出现
 *    `uri / handle / documentId / rootId / fileId / workId` 任何一格，换机后那格就是**假的**
 *    ——它指向的是导出那台设备的条目，接回去会把 A 片的数据钉到 B 片上。
 *    另外 `uri` 本身是隐私面（绝对路径 + 卷标），进公开仓库的备份文件就是泄露。
 * 2. **暂存表不许被进度读取面当正式行读**（决策 U6）。`relinkItems` 里的行指向的是
 *    「还没接上的本机文件」，一旦有人拿它当进度源，片库立刻出现凭空的「继续观看」，
 *    而那条位置属于一个还没被授权的目录。写正式表只许走 `applyRelinkRoot`。
 * 3. **移除根必须连带清暂存行**（决策 V1）。`purgeRoot` 的事务清单漏掉 `relinkItems`
 *    就等于留下「根都没了还在等重关联」的死行，报告页的条数从此对不上任何东西。
 *
 * 每条规则都配**正控制**：同一套扫描必须能在人造代码里抓到违规，防止正则退化成永真断言。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { describe, expect, it } from 'vitest';

// happy-dom 下 import.meta.url 不是 file: 协议，取进程工作目录（vitest 以仓库根启动）。
const ROOT = process.cwd();
const SRC = join(ROOT, 'src');

/** 注释里的「以前这里是 fileId」不该被当成写入口，扫描前先摘掉 */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function srcFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) srcFiles(full, out);
    else if (/\.(ts|vue)$/.test(entry)) out.push(relative(ROOT, full).split(sep).join('/'));
  }
  return out.sort();
}

const FILES = srcFiles(SRC);

function sourceOf(rel: string): string {
  return stripComments(readFileSync(join(ROOT, rel), 'utf8'));
}

/** 取 `name(...)` 之后配对的函数体（对象方法与普通函数都取，按括号深度而不是行号） */
function bodyOf(text: string, name: string): string {
  const pattern = new RegExp(`\\b${name}\\s*\\(`, 'g');
  for (const matched of text.matchAll(pattern)) {
    const rest = text.slice(matched.index);
    const open = rest.indexOf('{');
    if (open < 0) continue;
    if (rest.slice(0, open).includes(';')) continue;
    let depth = 0;
    for (let i = matched.index + open; i < text.length; i += 1) {
      if (text[i] === '{') depth += 1;
      else if (text[i] === '}') {
        depth -= 1;
        if (depth === 0) return text.slice(matched.index + open, i + 1);
      }
    }
  }
  throw new Error(`找不到 ${name} 的函数体`);
}

/**
 * 按**唯一锚点**取函数体：`bodyOf` 取同名首个匹配，方法名撞上接口声明时改用锚点定位。
 * 锚点须以 `(` 结尾；参数表按括号配平整段跳过后才找函数体——
 * `async importData(..., opts?: { skipSnapshot?: boolean })` 的第一个花括号是参数里的类型，
 * 不跳过的话取到的「函数体」只有那一小段，事务扫描会静默空跑。
 */
function bodyAfter(text: string, anchor: string): string {
  const at = text.indexOf(anchor);
  if (at < 0) throw new Error(`找不到锚点 ${anchor}`);
  const openParen = at + anchor.length - 1;
  let depth = 0;
  let from = openParen;
  for (let i = openParen; i < text.length; i += 1) {
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')') {
      depth -= 1;
      if (depth === 0) {
        from = i + 1;
        break;
      }
    }
  }
  const open = text.indexOf('{', from);
  if (open < 0) throw new Error(`${anchor} 之后没有函数体`);
  depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  throw new Error(`${anchor} 的函数体没有闭合`);
}

/** 取接口/类型声明的花括号内容 */
function interfaceBodyOf(text: string, name: string): string {
  const matched = new RegExp(`\\b${name}\\s*(?:<[^>]*>)?\\s*\\{`).exec(text);
  if (!matched) throw new Error(`找不到 ${name} 的声明`);
  const open = text.indexOf('{', matched.index);
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  throw new Error(`${name} 的声明没有闭合`);
}

/**
 * 本机身份 / 绝对路径类字段：出现在导出文档里即缺陷。
 *
 * 路径那三个键（BUG-04）与 `relativePath` / `dirPath` / `nfoPath` / `pathDigest` 不冲突——
 * 正则要求键名前面是 `{`、`,`、`(` 或空白，`relativePath` 那种拼在一块的词根本匹配不到，
 * 于是「备份里只许带根内相对路径」这条口径也从人工自觉变成了守卫。
 */
const NON_PORTABLE = [
  'uri',
  'handle',
  'documentId',
  'rootId',
  'fileId',
  'workId',
  'path',
  'filePath',
  'absolutePath',
];
const KEY_LITERAL = new RegExp(`(?:^|[{,(,\\s])(${NON_PORTABLE.join('|')})\\s*:`, 'g');
/** 接口里的字段声明（`fileId: string;`）与对象里的键写字面量同一条正则够用 */

function nonPortableKeysOf(code: string): string[] {
  return [...code.matchAll(KEY_LITERAL)].map((m) => m[1]);
}

/**
 * `collectLocalLibrary` 里那批 `refs.push({ fileId, rootIndex, fallbackPath })` 是**内部**引用表：
 * 它的存在正是为了把本机 id 换成便携键，属于导出前的一段中转，不进文档。
 * 扫描前先摘掉，否则规则 ① 会把「为剥离本机 id 而读的 id」也判成缺陷。
 */
function withoutInternalRefs(body: string): string {
  return body.replace(/\brefs\.push\(\s*\{[\s\S]*?\}\s*\)/g, ' ');
}

const EXPORT_SOURCE = 'src/services/backupLocalLibrary.ts';
/** HI-02 批次 C：片单域快照是第二个导出侧，规则 ① 同样适用（条目里那格 `nav` 是本机身份的宿主） */
const COLLECTIONS_EXPORT_SOURCE = 'src/services/backupCollections.ts';
const PURGE_SOURCE = 'src/services/localScanService.ts';
/**
 * 备份文档里本地片库那部分的类型定义（结构与导出实现分处两文件，两条都要扫）。
 * B5（2026-12-21）：类型契约按域拆文件后，重关联节点在 `relink.ts`、片单快照节点在 `backup.ts`。
 */
const TYPES_SOURCES = ['src/types/relink.ts', 'src/types/backup.ts'];
const NODE_INTERFACES = [
  'BackupLocalRootNode',
  'BackupLocalFileNode',
  'BackupLocalWorkNode',
  'BackupLocalParseOverrideNode',
  'BackupLocalPosterOverrideNode',
  'BackupLocalWorkMetadataNode',
  'BackupLocalProgressNode',
  'BackupLocalKvNode',
  // BK-03 批次 B：排除留痕也是一节导出文档，同样不许带本机身份
  'BackupLocalExcludedRoot',
  'BackupLocalLibrary',
  'BackupCollections',
  'BackupCollectionNode',
  'BackupCollectionItemNode',
  'BackupCollectionLocalRef',
];

/** 允许碰暂存表的文件：仓储自身、迁移/模式、写入侧（导出摊行 + 匹配应用）、事件与常量、以及只念条数的备份页/向导 */
const STAGING_ALLOWLIST = new Set([
  'src/db/kvKeys.ts',
  'src/db/migrations.ts',
  'src/db/repositories/relinkItemRepo.ts',
  'src/db/schema.ts',
  'src/services/backupLocalLibrary.ts',
  'src/services/backupRelinkService.ts',
  'src/services/backupService.ts',
  'src/services/events.ts',
  'src/services/localScanService.ts',
  'src/shared/constants.ts',
  'src/types/index.ts',
  // B5 拆分后类型契约分散在域文件里，暂存表的字段说明随之搬迁
  ...TYPES_SOURCES,
]);

/** 暂存表的标识符（quoted store 名 / 仓储 / `STORE_NAMES.x`），刻意不含 `relinkItems` 裸词——那是字段名 */
const STAGING_TOKEN = /relinkItemRepo|STORE_NAMES\.relinkItems|['"]relinkItems['"]/;

describe('备份重关联守卫（BK-02）', () => {
  it('扫到了源码文件（防目录移动后静默空跑）', () => {
    expect(FILES.length).toBeGreaterThan(300);
    expect(FILES).toContain(EXPORT_SOURCE);
    expect(FILES).toContain(COLLECTIONS_EXPORT_SOURCE);
    expect(FILES).toContain(PURGE_SOURCE);
  });

  it('① 导出侧的节点构造与文档类型都不许出现本机身份字段', () => {
    const source = sourceOf(EXPORT_SOURCE);
    const hits: string[] = [];
    // 导出主函数：摘掉内部引用表之后，剩下的都是要进文档的对象
    for (const block of [withoutInternalRefs(bodyOf(source, 'collectLocalLibrary'))]) {
      for (const key of nonPortableKeysOf(block)) hits.push(`collectLocalLibrary -> ${key}`);
    }
    for (const fn of ['toFileNode', 'toOrphanFileNode', 'toWorkNode', 'toProgressNode', 'summarizeLocalLibrary']) {
      for (const key of nonPortableKeysOf(bodyOf(source, fn))) hits.push(`${fn} -> ${key}`);
    }
    // 片单侧的导出构造：`nav` 只留在线族，本地族换成 `localRef` 锚点（`normalizeNav` 在导入侧，
    // 它写 `fileId: null` 是**强制清空**那一格，不是往文档里塞本机身份，故不在扫描面内）
    const collectionsSource = sourceOf(COLLECTIONS_EXPORT_SOURCE);
    for (const fn of ['collectCollections', 'toItemNode']) {
      for (const key of nonPortableKeysOf(bodyOf(collectionsSource, fn))) hits.push(`${fn} -> ${key}`);
    }
    const types = TYPES_SOURCES.map(sourceOf).join('\n');
    for (const name of NODE_INTERFACES) {
      for (const key of nonPortableKeysOf(interfaceBodyOf(types, name))) hits.push(`${name} -> ${key}`);
    }
    expect(hits).toEqual([]);
  });

  it('正控制：人造的导出节点带 fileId / uri 会被抓到', () => {
    const fake = 'function toFileNode(entry) { return { fileKey: k, fileId: entry.id, uri: entry.uri }; }';
    expect(nonPortableKeysOf(fake).sort()).toEqual(['fileId', 'uri']);
    // 绝对路径同样是缺陷（BUG-04），而根内相对路径必须放行——否则规则 ① 会被当成误报绕过
    const withPaths =
      'function toFileNode(entry) { return { relativePath: p, path: entry.path, filePath: f, absolutePath: a, dirPath: d, nfoPath: n, pathDigest: h }; }';
    expect(nonPortableKeysOf(withPaths).sort()).toEqual(['absolutePath', 'filePath', 'path']);
    // 内部引用表摘掉后不该再报（规则不能把「为剥离 id 而读 id」判成缺陷）
    const internal = 'async function collectLocalLibrary() { refs.push({ fileId: row.fileId, rootIndex: 1, fallbackPath: null }); return { roots: [] }; }';
    expect(nonPortableKeysOf(withoutInternalRefs(internal))).toEqual([]);
  });

  it('② 暂存表只由白名单文件读写，进度读取面一概不碰', () => {
    const hits: string[] = [];
    for (const rel of FILES) {
      if (STAGING_ALLOWLIST.has(rel)) continue;
      if (STAGING_TOKEN.test(sourceOf(rel))) hits.push(rel);
    }
    expect(hits).toEqual([]);
    // 进度与投影的读取面必须干净到连「暂存」二字都不出现（防止有人加个兜底读）
    for (const rel of [
      'src/services/playbackProgressService.ts',
      'src/services/localWorkProjectionService.ts',
      'src/db/repositories/playbackProgressRepo.ts',
    ]) {
      expect(sourceOf(rel)).not.toMatch(/relink/i);
    }
  });

  it('正控制：把进度服务改成读暂存表会被抓到', () => {
    const fake = "import { relinkItemRepo } from '@/db/repositories/relinkItemRepo';\nexport const list = () => relinkItemRepo.listBySession('s');";
    expect(STAGING_TOKEN.test(fake)).toBe(true);
    const viaStore = "const tx = await withTx(['relinkItems'], 'readonly', () => {});";
    expect(STAGING_TOKEN.test(viaStore)).toBe(true);
    // 字段名（`report.relinkItems`）不是仓储/库名，不该误报
    expect(STAGING_TOKEN.test('const n = report.relinkItems;')).toBe(false);
  });

  it('③ purgeRoot 的事务清单与清账调用都带上暂存行', () => {
    const body = bodyOf(sourceOf(PURGE_SOURCE), 'purgeRoot');
    expect(body).toMatch(/['"]relinkItems['"]/);
    expect(body).toMatch(/relinkItemRepo\.deleteByRoot\s*\(/);
  });

  it('正控制：漏掉暂存行的 purgeRoot 会被抓到', () => {
    const fake = `async purgeRoot(rootId) {
      await withTx(['localRoots', 'localFiles'], 'readwrite', async (tx) => { await localFileRepo.clearByRoot(rootId, tx); });
    }`;
    expect(/['"]relinkItems['"]/.test(fake)).toBe(false);
    expect(/relinkItemRepo\.deleteByRoot\s*\(/.test(fake)).toBe(false);
  });

  it('apply 的写面不产生文件事实（不写 localFiles / localWorks）', () => {
    const body = bodyOf(sourceOf('src/services/backupRelinkService.ts'), 'applyRelinkRoot');
    expect(body).not.toMatch(/localFileRepo\.save|localWorksRepo\.|localRootRepo\.save/);
    expect(body).toMatch(/playbackProgressRepo\.putGuarded\s*\(/);
  });

  it('正控制：apply 里写 localFiles 会被抓到', () => {
    const fake = 'async function applyRelinkRoot() { await localFileRepo.save(entry, tx); }';
    expect(/localFileRepo\.save\s*\(/.test(fake)).toBe(true);
  });
});

/**
 * ④ 事务范围必须覆盖事务里碰到的每一张表（BK-02 批次 F 抓到的真 bug）
 *
 * `withTx` 的清单少写一个 store，里面那句 `repo.get(id, tx)` 就会在 `objectStore()` 上抛
 * `NotFoundError` —— 单元测试里是红一片，真机上就是「点写回必失败」。这类漏写编译期看不出来
 * （签名是 `(store: string)`），跑一遍才炸，所以把它钉成静态口径：
 * 函数体里凡是**带 `tx` 实参**的仓储调用，它那张表必须在同一个 `withTx` 的清单里。
 *
 * 仓储名 → store 名是手抄的：本仓库没有「仓储自报 store」的入口（`STORE_NAMES` 在 `schema.ts`，
 * 仓储里是私有常量），所以这里显式列。加了新仓储就要在这里补一行——漏补会被自己的用例抓到。
 */
const REPO_STORE: Record<string, string> = {
  localRootRepo: 'localRoots',
  localFileRepo: 'localFiles',
  localWorksRepo: 'localWorks',
  localParseOverrideRepo: 'localParseOverrides',
  localPosterOverrideRepo: 'localPosterOverrides',
  workMetadataRepo: 'workMetadata',
  playbackProgressRepo: 'playbackProgress',
  relinkItemRepo: 'relinkItems',
  historyRepo: 'history',
  kvRepo: 'kv',
  collectionRepo: 'collections',
  collectionItemRepo: 'collectionItems',
  // F01：雷达台账也走 `resetAllData` 那一个事务，漏进 `withTx` 清单会在运行期抛 NotFoundError
  updateRadarRepo: 'updateRadar',
};

/** 取 `name(...)` 的实参文本（按括号深度配平，嵌套调用不会被截断） */
function callArgs(text: string, index: number): string {
  let depth = 0;
  for (let i = index; i < text.length; i += 1) {
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')') {
      depth -= 1;
      if (depth === 0) return text.slice(index + 1, i);
    }
  }
  return text.slice(index);
}

/** 一个函数体里所有「带 tx 实参」的仓储调用对应的 store 名 */
function txStoresOf(body: string): string[] {
  const out = new Set<string>();
  for (const matched of body.matchAll(/\b([a-zA-Z]+Repo)\s*\.\s*[a-zA-Z]+\s*\(/g)) {
    const repo = matched[1];
    const store = REPO_STORE[repo];
    if (!store) continue;
    const args = callArgs(body, (matched.index as number) + matched[0].length - 1);
    // `tx` 作为独立实参出现才算走外层事务；`{ tx: true }` 那种不算
    if (/(^|,)\s*tx\s*(,|\)|$)/.test(args)) out.add(store);
  }
  // 直接摸 store 的写法（`tx.objectStore(STORE_NAMES.kv)`）同样算进了事务范围
  for (const matched of body.matchAll(/tx\.objectStore\(\s*STORE_NAMES\.([a-zA-Z]+)/g)) out.add(matched[1]);
  return [...out].sort();
}

/** 同一个函数体里 `withTx([...])` 的清单（多个事务时取并集，够用且不会误放） */
function withTxStoresOf(body: string): string[] {
  const out = new Set<string>();
  for (const matched of body.matchAll(/\bwithTx\s*\(\s*\[/g)) {
    const open = (matched.index as number) + matched[0].length - 1;
    const close = body.indexOf(']', open);
    if (close < 0) continue;
    for (const name of body.slice(open, close).matchAll(/['"]([a-zA-Z]+)['"]/g)) out.add(name[1]);
  }
  return [...out].sort();
}

describe('事务范围与 store 清单（BK-02 批次 F）', () => {
  const source = sourceOf('src/services/backupRelinkService.ts');

  it('applyRelinkRoot 里带 tx 的仓储调用全在事务清单内', () => {
    const body = bodyOf(source, 'applyRelinkRoot');
    const declared = withTxStoresOf(body);
    const missing = txStoresOf(body).filter((store) => !declared.includes(store));
    expect(missing).toEqual([]);
    // 清单本身不能是空的（空清单等于这条断言永真）
    expect(declared.length).toBeGreaterThanOrEqual(7);
  });

  it('undoRelinkApply 同样对齐（撤销走的是一张不同的表集合）', () => {
    const body = bodyOf(source, 'undoRelinkApply');
    const declared = withTxStoresOf(body);
    expect(txStoresOf(body).filter((store) => !declared.includes(store))).toEqual([]);
    expect(declared).toContain('kv');
  });

  it('backupService.importData 的事务清单覆盖片单两表（REV-02 同款缺陷的静态防线）', () => {
    // 锚点取实现而不是接口声明：`bodyOf(source,'importData')` 会先命中 `BackupService` 里那行签名
    const body = bodyAfter(sourceOf('src/services/backupService.ts'), 'async importData(');
    const used = txStoresOf(body);
    const declared = withTxStoresOf(body);
    // 扫描确实看见了事务内的片单调用（否则下面两条是永真断言）
    expect(used).toContain('collectionItems');
    expect(used).toContain('collections');
    expect(used.filter((store) => !declared.includes(store))).toEqual([]);
    // 少写一个 store，覆盖模式那句 `clear(tx)` 就在事务外自开事务，外层事务提前提交 →
    // 「清了一半库」——正是 REV-02 当年那个 `InvalidStateError` 的形态
    expect(declared).toContain('collections');
    expect(declared).toContain('collectionItems');
  });

  it('正控制：清单漏掉 localFiles 而事务里读它，会被抓到', () => {
    const fake = `async function applyRelinkRoot() {
      await withTx(['localRoots', 'playbackProgress'], 'readwrite', async (tx) => {
        const entry = await localFileRepo.get(item.fileId, tx);
        await playbackProgressRepo.putGuarded(row, takenAt, tx);
      });
    }`;
    expect(txStoresOf(fake)).toEqual(['localFiles', 'playbackProgress']);
    expect(withTxStoresOf(fake)).toEqual(['localRoots', 'playbackProgress']);
    expect(txStoresOf(fake).filter((s) => !withTxStoresOf(fake).includes(s))).toEqual(['localFiles']);
  });

  it('正控制：不带 tx 的自开事务调用不该被算进范围（REV-01 的另一半）', () => {
    const fake = "await withTx(['kv'], 'readwrite', async (tx) => { const n = await kvRepo.get(key); });";
    expect(txStoresOf(fake)).toEqual([]);
    expect(withTxStoresOf(fake)).toEqual(['kv']);
  });
});
