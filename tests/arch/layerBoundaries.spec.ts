/**
 * 分层边界守卫（B10②）
 *
 * 这是仓库里第一个「扫源码文件」的测试：断言不落在某个函数上，而落在
 * 「以后谁都不许这样写」上。三条口径都对应实测过的存量违规，不是预防性的：
 *
 * 1. `kvRepo.get/set/delete` 的键位必须是登记过的常量。原先 `playabilityService:90/96`
 *    直接写 `'source-empty-streak'`，与 `libraryService` 的局部常量指向同一条 kv 记录，
 *    改一侧键名会静默分裂成两份状态。
 * 2. 视图/组件不许 import `@/db/**`。原先 `LiveView.vue` 自己拿 `kvRepo` 读写频道收藏
 *    （B10③ 已把键与读写口径搬进 `channelPrefsService`）。
 * 3. 表现层（视图 / 组件 / 组合式函数）不许**值**依赖 `@/sources/**`（绕过服务层直接用源适配层）。
 *    纯类型 import 允许：它编译期擦除，不产生运行时耦合。
 * 4. 备份 kv 白名单必须与迁移前的字面快照逐键等集——这是安全约束：白名单一旦放宽，
 *    导入侧就变成「任意键写入通道」，手改的备份能盖掉 `backup-encryption-key`。
 * 5. `Share.share` 的入参不许吃 `convertFileSrc` / `toPlayableUrl` 的产物。真机 12-02 实测：
 *    备份分享出去的 `https://localhost/_capacitor_file_/…` 是只属于本应用 WebView 的虚拟主机，
 *    `@capacitor/share` 只把 `file:` 开头的 url 送进 FileProvider，http 形态会被当成一段纯文本链接，
 *    系统面板回「没有任何推荐的分享对象」。分享必须走 `toShareUrl` 或手拼 `file://`。
 *
 * 关于「会不会误伤」：每条规则都配了一条**正控制**（同一段代码里必须能抓到人造违规），
 * 防止正则退化成永真断言。扫描口径见 `srcOf`/`literalsOf`：字符串字面量按 token 取，
 * 注释里的 `danmakuLikes:` 这类散文引用不算违规。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  BACKUP_KV_EXACT_KEYS,
  BACKUP_KV_PREFIXES,
  isBackupKvKey,
  KV_EXACT_KEYS,
  KV_PREFIX_KEYS,
} from '@/db/kvKeys';

// happy-dom 下 import.meta.url 不是 file: 协议，只能取进程工作目录（vitest 以仓库根启动）；
// 取错目录由下面「扫到了源码文件」那条断言拦住。
const ROOT = process.cwd();
const SRC = join(ROOT, 'src');

/** 登记表自己的键字面量、以及 SCF 冻结层的 10 个历史键——这两处是合法的「唯一出处」 */
const KEY_HOME_FILES = new Set([
  relative(ROOT, join(SRC, 'db', 'kvKeys.ts')).split(sep).join('/'),
  relative(ROOT, join(SRC, 'shared', 'constants.ts')).split(sep).join('/'),
]);

/**
 * 表现层值依赖源适配层的存量基线（B10③ 只搬得动 `LiveView` 那条 db 穿透；
 * 这 2 处要么需要给服务层补一层薄封装，要么属于并行会话正在改的文件）。
 * 口径：**只减不增**——新增一条即红；删掉一条时也红，逼着把清单同步缩回去。
 *
 * B3① 把兜底链从 `PlayerView.vue` 搬进 `usePlaybackSession.ts` 时这两条并没有消失，
 * 只是换了宿主文件，所以扫描口径同时扩到 `src/composables/`：组合式函数同样是表现层，
 * 搬文件不许变成绕过本规则的后门。
 */
const SOURCES_IMPORT_BASELINE = [
  'src/components/live/LivePlayer.vue :: normalizeFormat',
  'src/components/live/ReplayPlayer.vue :: normalizeFormat',
  'src/composables/usePlaybackSession.ts :: parseSeasonNumber',
  'src/composables/usePlaybackSession.ts :: pickPlayCandidates',
];

/** 表现层口径：视图、组件，以及 B3 之后承接业务逻辑的组合式函数 */
const PRESENTATION_SCOPE = /^src\/(views|components|composables)\//;

/** 备份白名单的字面快照（迁移前后必须一致；改动它属于安全评审） */
const BACKUP_ALLOWLIST_SNAPSHOT = {
  exact: ['import-records'],
  prefixes: ['danmakuLikes:', 'skipmark:'],
};

function srcFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) srcFiles(full, out);
    else if (/\.(ts|vue)$/.test(entry)) out.push(relative(ROOT, full).split(sep).join('/'));
  }
  return out.sort();
}

function srcOf(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf8');
}

/**
 * 取源码里的字符串字面量 token（跳过行注释与块注释）。
 * 模板串按「到下一个未转义反引号」截断，够本守卫用（登记键都不是插值串）。
 */
function literalsOf(code: string): string[] {
  const found: string[] = [];
  let i = 0;
  while (i < code.length) {
    const c = code[i];
    if (c === '/' && code[i + 1] === '*') {
      const end = code.indexOf('*/', i + 2);
      i = end === -1 ? code.length : end + 2;
      continue;
    }
    if (c === '/' && code[i + 1] === '/') {
      const end = code.indexOf('\n', i);
      i = end === -1 ? code.length : end;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      let text = '';
      while (j < code.length && code[j] !== c) {
        if (code[j] === '\\') {
          j += 2;
          continue;
        }
        text += code[j];
        j += 1;
      }
      found.push(text);
      i = j + 1;
      continue;
    }
    i += 1;
  }
  return found;
}

/** 键位位置：`kvRepo.get<T>(...)` / `kvRepo.set(...)` 之后第一个非空白字符 */
const KV_CALL_ARG = /kvRepo\s*\.\s*(?:get|set|delete|has)\s*(?:<[\s\S]*?>\s*)?\(\s*/g;
/** import 语句（含 `import type`、双引号与 `from` 换行的写法）；组 1 = 子句，组 2 = 模块路径。
 *  子句用 `[^;]*?` 而非 `[\s\S]*?`：跨行 import 照样匹配，但不会越过 `;` 把
 *  `import './x.css';` 这类无 `from` 的副作用 import 和下一条语句粘成一句。 */
const IMPORT_STMT = /\bimport\s+([^;]*?)\s*from\s*['"]([^'"]+)['"]/g;

/**
 * 取 `Share.share(` 之后到配对右括号的整段实参（按括号深度走，不用非贪婪正则：
 * `url: await toShareUrl(path)` 里的内层括号会把 `[^)]*\)` 截断在违规词之前）。
 */
function callBlock(code: string, openParen: number): string {
  let depth = 0;
  for (let i = openParen; i < code.length; i += 1) {
    const c = code[i];
    if (c === '(') depth += 1;
    else if (c === ')') {
      depth -= 1;
      if (depth === 0) return code.slice(openParen, i + 1);
    }
  }
  return code.slice(openParen);
}

/** 分享面入口：`Share.share(...)`（动态 import 后的调用形态一致） */
const SHARE_CALL = /Share\s*\.\s*share\s*\(/g;
/** 分享实参里禁止出现的形态：WebView 虚拟主机地址 */
const SHARE_VIRTUAL_URL_CALL = /\b(convertFileSrc|toPlayableUrl)\b/;

function isTypeOnly(clause: string): boolean {
  const text = clause.trim();
  if (text.startsWith('type ')) return true;
  const inner = clause.replace(/[{}]/g, ' ').trim();
  if (!inner) return false;
  return inner.split(',').map((p) => p.trim()).filter(Boolean).every((p) => p.startsWith('type '));
}

function importedNames(clause: string): string[] {
  const inner = clause.replace(/^type\s+/, '').replace(/[{}]/g, ' ').trim();
  if (!inner) return [];
  return inner
    .split(',')
    .map((part) => part.trim().replace(/^type\s+/, ''))
    .filter(Boolean);
}

const files = srcFiles(SRC);

describe('B10② 分层边界守卫', () => {
  it('扫到了源码文件（防目录移动后静默空跑）', () => {
    expect(files.length).toBeGreaterThan(300);
    expect(files).toContain('src/db/kvKeys.ts');
  });

  it('kvRepo 键位不出现裸字符串字面量', () => {
    const hits: string[] = [];
    for (const rel of files) {
      const code = srcOf(rel);
      for (const m of code.matchAll(KV_CALL_ARG)) {
        const next = code[m.index + m[0].length];
        if (next === "'" || next === '"' || next === '`') hits.push(`${rel}:${lineAt(code, m.index)}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it('正控制：人造的裸键确实会被抓到', () => {
    const fake = "const x = await kvRepo.get<Record<string, number>>('source-empty-streak');";
    const m = KV_CALL_ARG.exec(fake);
    expect(m, '正则必须匹配到调用点').toBeTruthy();
    expect(fake[m!.index + m![0].length]).toBe("'");
    KV_CALL_ARG.lastIndex = 0;
  });

  it('视图/组件不 import 数据层（@/db/**）', () => {
    const hits: string[] = [];
    for (const rel of files) {
      if (!/^src\/(views|components)\//.test(rel)) continue;
      for (const m of srcOf(rel).matchAll(IMPORT_STMT)) {
        if (m[2].startsWith('@/db/')) hits.push(`${rel}:${lineAt(srcOf(rel), m.index)} -> ${m[2]}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it('正控制：视图里的人造 @/db import 确实会被抓到', () => {
    const fake = "import { kvRepo } from '@/db/repositories/kvRepo';";
    const m = IMPORT_STMT.exec(fake);
    expect(m, '正则必须匹配到 import').toBeTruthy();
    expect(m![2].startsWith('@/db/')).toBe(true);
    IMPORT_STMT.lastIndex = 0;
  });

  it('表现层对 @/sources/** 的值依赖不超基线（只减不增）', () => {
    const hits: string[] = [];
    for (const rel of files) {
      if (!PRESENTATION_SCOPE.test(rel)) continue;
      const code = srcOf(rel);
      for (const m of code.matchAll(IMPORT_STMT)) {
        if (!m[2].startsWith('@/sources/')) continue;
        if (isTypeOnly(m[1])) continue;
        for (const name of importedNames(m[1])) hits.push(`${rel} :: ${name}`);
      }
    }
    expect(hits.sort()).toEqual([...SOURCES_IMPORT_BASELINE].sort());
  });

  it('正控制：纯类型 import 放行、值 import 计入库', () => {
    expect(isTypeOnly('type { LiveChannel }')).toBe(true);
    expect(isTypeOnly('{ httpClient, type HttpRequestOptions }')).toBe(false);
    expect(importedNames('{ a, type B }')).toEqual(['a', 'B']);
  });

  it('登记的键唯一，且字面量只在登记表/冻结层出现一次', () => {
    const registered = [...KV_EXACT_KEYS, ...KV_PREFIX_KEYS];
    expect(new Set(registered).size).toBe(registered.length);

    const strays: string[] = [];
    for (const rel of files) {
      if (KEY_HOME_FILES.has(rel)) continue;
      const code = srcOf(rel);
      const wanted = new Set(registered);
      for (const lit of literalsOf(code)) {
        if (wanted.has(lit)) strays.push(`${rel}:${lineAt(code, code.indexOf(lit))} = ${lit}`);
      }
    }
    expect(strays).toEqual([]);
  });

  it('备份 kv 白名单与迁移前的字面快照逐键等集', () => {
    expect([...BACKUP_KV_EXACT_KEYS].sort()).toEqual([...BACKUP_ALLOWLIST_SNAPSHOT.exact].sort());
    expect([...BACKUP_KV_PREFIXES].sort()).toEqual([...BACKUP_ALLOWLIST_SNAPSHOT.prefixes].sort());
  });

  it('备份白名单只放用户数据：凭据与备份自身元数据一律拒收', () => {
    expect(isBackupKvKey('import-records')).toBe(true);
    expect(isBackupKvKey('danmakuLikes:m1#1')).toBe(true);
    expect(isBackupKvKey('skipmark:m1')).toBe(true);
    for (const forbidden of ['backup-encryption-key', 'backup-index', 'backup-file:z', 'app-settings']) {
      expect(isBackupKvKey(forbidden), forbidden).toBe(false);
    }
  });

  it('Share.share 的实参不吃 convertFileSrc / toPlayableUrl 的产物', () => {
    const hits: string[] = [];
    for (const rel of files) {
      const code = srcOf(rel);
      for (const m of code.matchAll(SHARE_CALL)) {
        const block = callBlock(code, m.index + m[0].length - 1);
        if (SHARE_VIRTUAL_URL_CALL.test(block)) hits.push(`${rel}:${lineAt(code, m.index)}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it('正控制：把虚拟主机 URL 交给分享面板会被抓到，file:// 形态不误报', () => {
    const fake = [
      "await Share.share({ title: 'x', url: await toPlayableUrl(path) });",
      'await Share.share({ url: Capacitor.convertFileSrc(uri.uri) });',
      "Share.share({ url: 'file://' + result.path });",
    ];
    const flagged = fake.filter((line) => {
      const m = SHARE_CALL.exec(line);
      SHARE_CALL.lastIndex = 0;
      return m !== null && SHARE_VIRTUAL_URL_CALL.test(callBlock(line, m.index + m[0].length - 1));
    });
    expect(flagged).toHaveLength(2);
  });
});

function lineAt(code: string, index: number): number {
  return code.slice(0, index).split('\n').length;
}
