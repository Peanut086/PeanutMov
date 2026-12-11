/**
 * 片单数据域守卫（HI-02 批次 E）
 *
 * 与 `projectionGuards.spec.ts` / `relinkBackupGuard.spec.ts` 同一类测试：断言不落在某个函数上，
 * 而落在「以后谁都不许这样写」上。HI-02 新造了两张表、一个服务、一个 store、四个界面件，
 * 口径写在注释里挡不住下一个人，所以钉成机器闸：
 *
 * 1. **仓储引用面等集**。片单两张表只有五个引用者（写主 / 备份快照 / 导入 / 重关联写回 / 清库），
 *    视图与组件一个都不许出现——绕过服务直接拿仓储，就绕过了上限校验与「同单同作品并线索」；
 * 2. **事务面等集**。`withTx` 里出现 `collections` / `collectionItems` 的模块同样只有那几个，
 *    而且条目表比本体多一个引用者（重关联只写 `pendingRelink`），少一个就说明有人另起了口子；
 * 3. **键口径单点**。条目主键 `stableId('colitem', 单 id, 作品键)` 与片单主键 `stableId('col', ...)`
 *    只在 `collectionService` 出现。抄第二处就有「同单同作品」两种算法，而验收标准正是靠主键成立的；
 * 4. **折叠只有一处真值**。`foldCollectionItems` 只许被 store 值调用（决策 D8：卡是视图模型，
 *    不落库也不在界面各折一遍）；表现层对服务层与折叠层只许 `import type`。
 * 5. **决策 D4 的方向性**。收藏侧零依赖片单；片单侧读收藏表只为数源，不许写它——
 *    双向同步的终点是两处真值，谁后写谁赢。
 * 6. **v19 三处登记成对**。schema 的 store 名 / 表定义 / 迁移里的 `createObjectStore` 与
 *    `createIndex`，以及仓储实际用到的索引名，四方必须指同一批键。升级规则 1 说索引建了删不掉，
 *    所以这里宁可当复读机：写错一个名字，线上就是「读不到条目」而不是「报错」。
 * 7. **入口可达**（P0-1 的教训：页面与台账都在，缺的只是入口，于是闭环断在界面外）。
 *
 * 与前几个守卫同一规矩：每条都配**正控制**（同一段人造源码必须被抓），防止正则退化成永真断言。
 * 扫描前一律摘注释——`migrations.ts` 里那句「主键分别 = `stableId('col', ...)`」是散文，不算键出处。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { describe, expect, it } from 'vitest';

// happy-dom 下 import.meta.url 不是 file: 协议，取进程工作目录（vitest 以仓库根启动）。
const ROOT = process.cwd();
const SRC = join(ROOT, 'src');

const COLLECTION_REPO = '@/db/repositories/collectionRepo';
const COLLECTION_ITEM_REPO = '@/db/repositories/collectionItemRepo';
const COLLECTION_SERVICE = '@/services/collectionService';
const COLLECTION_FOLD = '@/services/collectionFold';
const COLLECTION_STORE = '@/stores/collectionStore';

/** 规则 1：仓储引用面。`backupRelinkService` 只出现在条目表——它只把 `pendingRelink` 落回条目行 */
const REPO_IMPORT_ALLOWLIST = {
  [COLLECTION_REPO]: [
    'src/services/backupCollections.ts',
    'src/services/backupService.ts',
    'src/services/collectionService.ts',
    'src/services/settingsService.ts',
  ],
  [COLLECTION_ITEM_REPO]: [
    'src/services/backupCollections.ts',
    'src/services/backupRelinkService.ts',
    'src/services/backupService.ts',
    'src/services/collectionService.ts',
    'src/services/settingsService.ts',
  ],
} as const;

/** 规则 2：直接开盘表事务的模块（仓储自己 + 服务层三面写 + 导入 + 重关联 + `resetAllData`） */
const TX_STORE_ALLOWLIST = {
  collections: [
    'src/db/repositories/collectionRepo.ts',
    'src/services/backupService.ts',
    'src/services/collectionService.ts',
    'src/services/settingsService.ts',
  ],
  collectionItems: [
    'src/db/repositories/collectionItemRepo.ts',
    'src/services/backupRelinkService.ts',
    'src/services/backupService.ts',
    'src/services/collectionService.ts',
    'src/services/settingsService.ts',
  ],
} as const;

/** 规则 5：片单侧的文件集合（判定「不许写收藏」的范围，逐个点名而不是按目录猜） */
const COLLECTION_SIDE = [
  'src/services/collectionService.ts',
  'src/services/collectionFold.ts',
  'src/stores/collectionStore.ts',
  'src/components/collections/CollectionSheet.vue',
  'src/components/collections/CollectionWorkCard.vue',
  'src/views/CollectionsView.vue',
  'src/views/CollectionDetailView.vue',
];

/** 规则 6：v19 的表名与索引名。三处登记共用这一份，改一处即红 */
const V19_TABLES = { collections: 'by-updated', collectionItems: 'by-collection' } as const;

/** import 语句（含 `import type` 与多行子句）；组 1 = 子句，组 2 = 模块路径 */
const IMPORT_STMT = /\bimport\s+([^;]*?)\s*from\s*['"]([^'"]+)['"]/g;
/** `withTx(['a', 'b'], ...)` 的 store 清单（跨行也一样收） */
const WITH_TX_STORES = /withTx\s*\(\s*\[([^\]]*)\]/g;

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

function importClauses(code: string, modulePath: string): string[] {
  const out: string[] = [];
  for (const m of code.matchAll(IMPORT_STMT)) if (m[2] === modulePath) out.push(m[1].trim());
  return out;
}

function importsModule(code: string, modulePath: string): boolean {
  return importClauses(code, modulePath).length > 0;
}

function importersOf(modulePath: string): string[] {
  const hits = new Set<string>();
  for (const relPath of files) if (importsModule(src(relPath), modulePath)) hits.add(relPath);
  return [...hits].sort();
}

/** 纯类型 import（编译期擦除，不产生运行时耦合）——口径同 `layerBoundaries.spec.ts` */
function isTypeOnly(clause: string): boolean {
  return clause.startsWith('type ') || /\btype\s+\w/.test(clause);
}

/** 表现层对某模块的**值**依赖：`import { collectionService }` 算，`import type { … }` 不算 */
function valueDependents(modulePath: string): string[] {
  const hits: string[] = [];
  for (const relPath of files) {
    if (!/^src\/(views|components|composables)\//.test(relPath)) continue;
    const bad = importClauses(src(relPath), modulePath).some((clause) => !isTypeOnly(clause));
    if (bad) hits.push(relPath);
  }
  return hits.sort();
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

/** 调用了某个导出名（`name(` 形态，跳过 `function name(` 自身的声明） */
function callersOf(name: string): string[] {
  const call = new RegExp(`(?<!\\bfunction\\s)(?<!\\basync\\s)\\b${name}\\s*\\(`);
  return files.filter((relPath) => call.test(src(relPath))).sort();
}

/** 取 `if (oldVersion < N) { … }` 的体（按括号配对，不随行号漂移） */
function migrationStep(text: string, version: number): string {
  const at = text.indexOf(`if (oldVersion < ${version})`);
  if (at < 0) throw new Error(`迁移里没有 v${version} 这一步`);
  const open = text.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  throw new Error(`迁移 v${version} 的块没有闭合`);
}

describe('片单数据域的引用面（HI-02 决策 D2/D4/D8）', () => {
  it('扫到了源码文件（防目录移动后静默空跑）', () => {
    expect(files.length).toBeGreaterThan(300);
    expect(files).toContain('src/services/collectionService.ts');
    expect(files).toContain('src/views/CollectionDetailView.vue');
  });

  it('片单仓储只有服务层与备份/清库链路能引用，视图组件一个都不行', () => {
    for (const [modulePath, allowlist] of Object.entries(REPO_IMPORT_ALLOWLIST)) {
      expect(importersOf(modulePath)).toEqual([...allowlist]);
    }
  });

  it('正控制：视图里 import 仓储会被同一条规则抓出', () => {
    const fake = "import { collectionRepo } from '@/db/repositories/collectionRepo';";
    expect(importsModule(fake, COLLECTION_REPO)).toBe(true);
    expect(Object.values(REPO_IMPORT_ALLOWLIST).flat().some((p) => /views|components/.test(p))).toBe(false);
  });

  it('盘表事务只由白名单模块开（绕过服务 = 绕过上限校验与同单同作品并线索）', () => {
    for (const [store, allowlist] of Object.entries(TX_STORE_ALLOWLIST)) {
      expect(txScopes(store)).toEqual([...allowlist]);
    }
  });

  it('正控制：`withTx([... collectionItems ...])` 的跨行写法也算开了盘表事务', () => {
    const fake = "await withTx(\n  ['collectionItems', 'kv'],\n  'readwrite',\n  () => {},\n);";
    expect(opensTx(fake, 'collectionItems')).toBe(true);
    expect(opensTx(fake, 'collections')).toBe(false);
  });

  it('条目与片单主键只在 `collectionService` 构造（抄第二处就会有两种「同单同作品」）', () => {
    const keySite = /\bstableId\(\s*['"]col(item)?['"]/;
    const hits = files.filter((relPath) => keySite.test(src(relPath)));
    expect(hits).toEqual(['src/services/collectionService.ts']);
  });

  it('正控制：界面自己重算 `stableId(\'colitem\', …)` 会被同一条规则抓出', () => {
    expect(/\bstableId\(\s*['"]col(item)?['"]/.test("const id = stableId('colitem', cid, key);")).toBe(true);
    // 注释里的散文不算出处——摘注释后那句应当消失
    expect(/\bstableId\(\s*['"]col(item)?['"]/.test(stripComments("// 主键 = stableId('colitem', …)"))).toBe(false);
  });

  it('折叠只在 store 里跑（决策 D8：卡是视图模型，不在界面各折一遍）', () => {
    expect(callersOf('foldCollectionItems')).toEqual(['src/stores/collectionStore.ts']);
    expect(callersOf('cardOrderToItemOrder')).toEqual(['src/stores/collectionStore.ts']);
  });

  it('表现层对片单服务与折叠层只许类型依赖，值依赖一律走 store', () => {
    expect(valueDependents(COLLECTION_SERVICE)).toEqual([]);
    expect(valueDependents(COLLECTION_FOLD)).toEqual([]);
    // 正控制：同一份源码换成值 import 就该被抓
    expect(isTypeOnly('type { CollectionItemSnapshot }')).toBe(true);
    expect(isTypeOnly('{ collectionService }')).toBe(false);
  });

  it('收藏侧零依赖片单，片单侧只读收藏（决策 D4 不做双向同步）', () => {
    const favoriteSide = files.filter((relPath) => /favorite/i.test(relPath));
    expect(favoriteSide.length).toBeGreaterThan(0);
    for (const relPath of favoriteSide) {
      const code = src(relPath);
      expect(importsModule(code, COLLECTION_SERVICE), relPath).toBe(false);
      expect(importsModule(code, COLLECTION_STORE), relPath).toBe(false);
      expect(importsModule(code, COLLECTION_FOLD), relPath).toBe(false);
    }
    // 片单侧读 `favorites` 只为数源（`sourceCountByRoot`），写收藏的口子一个都不许出现
    for (const relPath of COLLECTION_SIDE) {
      const code = src(relPath);
      expect(/favoriteRepo\s*\.\s*(?:save|remove|clear|put)\s*\(/.test(code), relPath).toBe(false);
    }
    // 正控制：把收藏写口塞进片单文件必须被抓
    expect(/favoriteRepo\s*\.\s*(?:save|remove|clear|put)\s*\(/.test('await favoriteRepo.save(row);')).toBe(true);
  });
});

describe('片单 v19 的登记一致性（升级规则 1）', () => {
  const schemaText = src('src/db/schema.ts');
  const migrationText = src('src/db/migrations.ts');

  it('两张表在 store 名、表定义、迁移三处成对出现', () => {
    const step = migrationStep(migrationText, 19);
    for (const [table, index] of Object.entries(V19_TABLES)) {
      expect(schemaText, table).toContain(`${table}: '${table}'`);
      expect(schemaText, table).toMatch(new RegExp(`\\n\\s*${table}:\\s*\\{`));
      expect(step, table).toContain(`createObjectStore('${table}'`);
      expect(step, table).toContain(`createIndex('${index}'`);
    }
  });

  it('仓储只按登记过的索引名取数（名字写错是「读不到条目」而不是报错）', () => {
    const indexNames = Object.values(V19_TABLES);
    for (const relPath of ['src/db/repositories/collectionRepo.ts', 'src/db/repositories/collectionItemRepo.ts']) {
      const used = [...src(relPath).matchAll(/\.index\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
      expect(used.length, relPath).toBeGreaterThan(0);
      expect([...new Set(used)].sort(), relPath).toEqual(
        [...new Set(indexNames.filter((name) => used.includes(name)))].sort(),
      );
    }
  });

  it('片单入口在路由与设置页都登记着（P0-1：页面就位但没入口，闭环就断在界面外）', () => {
    const routerText = src('src/router/index.ts');
    expect(routerText).toContain("path: '/collections'");
    expect(routerText).toContain("path: '/collections/:id'");
    // 路由用的是懒加载 `() => import(...)`，不是 import 语句，所以按文本核对引用面
    expect(routerText).toContain("import('@/views/CollectionsView.vue')");
    expect(routerText).toContain("import('@/views/CollectionDetailView.vue')");
    expect(src('src/views/SettingsView.vue')).toContain("go('/collections')");
  });
});
