/**
 * C5：`KvSchema` 与 kv 登记表的机器校验
 *
 * B10 建登记表时在 `KV_EXACT_KEYS` 的注释里留了一句实话：「`KvSchema` 的键位是类型，运行时
 * 拿不到……不能保证每个 KvSchema 条目都登记了」。C5 就是把这句话作废——用 TypeScript 编译器
 * API 直接解析 `src/db/kvKeys.ts` 的接口成员，两侧集合逐个对齐，静态读出的键集还要和运行时
 * 真正导出的数组比一次（否则测试可能守着一份过期形状自证清白）。
 *
 * 四条口径：
 * 1. **`KvSchema` 的每个成员都要被解析器认得**：只接受「字符串字面量属性」与
 *    `` `${前缀}${string}` `` 单插值索引签名。`[key: string]` 这种宽索引签名一旦出现就记账——
 *    它会让整页登记表失去意义，绝不能被静默跳过。
 * 2. **两侧等集**（精确键与前缀各算一遍，双向）：登记表漏一条 = 换机即丢 / 键名无人认领；
 *    登记表多一条 = schema 里根本没这个落库形状，查表契约骗人。
 * 3. **静态读出 == 运行时导出**：解析到的键集必须和 `KV_EXACT_KEYS` / `KV_PREFIX_KEYS` /
 *    `BACKUP_*` 四份实际数组一致，防止登记表被人换成 `Set`、`concat` 之类本守卫读不懂的形态后
 *    悄悄降级。
 * 4. **备份白名单只能是登记表的子集**：导入侧是「按名单照单全收」的通道，一个没登记过的键
 *    进了白名单等于开了后门（同一张 kv 表里躺着 `backup-encryption-key`）。
 *
 * 首跑就抓到一条真漂移：`relink-stats:<sessionId>`（BK-02 的采样记账）有前缀常量、有
 * `backupRelinkService` 的三处读写、有落库形状，唯独 `KvSchema` 里没登记——已随本批补上。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';

import {
  BACKUP_KV_EXACT_KEYS,
  BACKUP_KV_PREFIXES,
  KV_EXACT_KEYS,
  KV_PREFIX_KEYS,
} from '@/db/kvKeys';

// happy-dom 下 import.meta.url 不是 file: 协议，取进程工作目录（vitest 以仓库根启动）
const ROOT = process.cwd();
/** 键常量的两个「家」：登记表本身 + SCF 冻结层（10 个历史键从这里 re-export） */
const KEY_HOME_FILES = ['src/db/kvKeys.ts', 'src/shared/constants.ts'].map((rel) => join(ROOT, rel));

const sourceOf = (file: string): string => readFileSync(file, 'utf8');
const parse = (text: string, fileName: string): ts.SourceFile =>
  ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

interface SchemaKeys {
  exact: string[];
  prefixes: string[];
  /** 解析器看不懂的成员——必须为空，否则本守卫会静默漏检 */
  unsupported: string[];
}

/** 把两个「家」里的 `const X = 'literal'` 收进一张表，供登记表按标识符反查键值 */
function keyLiterals(): Map<string, string> {
  const out = new Map<string, string>();
  for (const file of KEY_HOME_FILES) {
    const visit = (node: ts.Node): void => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer !== undefined &&
        ts.isStringLiteral(node.initializer)
      ) {
        out.set(node.name.text, node.initializer.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(parse(sourceOf(file), file));
  }
  return out;
}

/** 解析 `KvSchema` 接口成员：精确键 / 前缀模板串 / 认不出的形状 */
function schemaKeysOf(text: string, fileName = 'kvSchema.ts'): SchemaKeys {
  let iface: ts.InterfaceDeclaration | null = null;
  const visit = (node: ts.Node): void => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === 'KvSchema') iface = node;
    ts.forEachChild(node, visit);
  };
  visit(parse(text, fileName));
  if (!iface) throw new Error('找不到 `KvSchema` 接口——它改名或挪文件了，本守卫需要跟着搬');
  const keys: SchemaKeys = { exact: [], prefixes: [], unsupported: [] };
  for (const member of (iface as ts.InterfaceDeclaration).members) {
    if (ts.isPropertySignature(member) && member.name) {
      // `spider_load_failures` 这种合法标识符写法与 `'app-settings'` 等价，两种都要收
      const name = ts.isStringLiteral(member.name)
        ? member.name.text
        : ts.isIdentifier(member.name)
          ? member.name.text
          : null;
      if (name !== null) {
        keys.exact.push(name);
        continue;
      }
    }
    if (ts.isIndexSignatureDeclaration(member)) {
      const param = member.parameters[0];
      const type = param?.type;
      if (!type || !ts.isTemplateLiteralTypeNode(type)) {
        keys.unsupported.push(`[key: ${param?.type?.getText() ?? '?'}]`);
        continue;
      }
      const span = type.templateSpans[0];
      const isSingleStringTail =
        type.templateSpans.length === 1 &&
        span !== undefined &&
        span.type.kind === ts.SyntaxKind.StringKeyword &&
        span.literal.text === '';
      if (!type.head.text || !isSingleStringTail) {
        keys.unsupported.push(type.getText());
        continue;
      }
      keys.prefixes.push(type.head.text);
      continue;
    }
    keys.unsupported.push(member.getText());
  }
  return keys;
}

/** 读出 `export const NAME: readonly string[] = [KV_KEY_A, KV_PREFIX_B]` 的实际键值 */
function registryOf(text: string, fileName: string, declName: string, literals: Map<string, string>): string[] {
  const arrays: ts.NodeArray<ts.Expression>[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === declName &&
      node.initializer !== undefined &&
      ts.isArrayLiteralExpression(node.initializer)
    ) {
      arrays.push(node.initializer.elements);
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(text, fileName));
  if (arrays.length !== 1) {
    throw new Error(`${declName} 不再是「一份数组字面量」（找到 ${arrays.length} 处）——登记表换了形态，本守卫读不懂`);
  }
  return [...arrays[0]!].map((el) => {
    if (!ts.isIdentifier(el)) {
      throw new Error(`${declName} 里出现了非标识符元素：${el.getText()}（键值必须来自本页/冻结层的字符串常量）`);
    }
    const value = literals.get(el.text);
    if (value === undefined) {
      throw new Error(`${declName} 引用的 ${el.text} 在登记表/冻结层里不是字符串字面量`);
    }
    return value;
  });
}

/** 两侧等集判定：四个方向各列一份差集，空集才算过 */
function parityGaps(schema: SchemaKeys, exact: string[], prefixes: string[]) {
  return {
    schemaExactUnregistered: schema.exact.filter((k) => !exact.includes(k)),
    exactNotInSchema: exact.filter((k) => !schema.exact.includes(k)),
    schemaPrefixUnregistered: schema.prefixes.filter((p) => !prefixes.includes(p)),
    prefixNotInSchema: prefixes.filter((p) => !schema.prefixes.includes(p)),
  };
}

const kvKeysSource = sourceOf(KEY_HOME_FILES[0]!);
const literals = keyLiterals();
const schema = schemaKeysOf(kvKeysSource, KEY_HOME_FILES[0]!);
const staticExact = registryOf(kvKeysSource, KEY_HOME_FILES[0]!, 'KV_EXACT_KEYS', literals);
const staticPrefixes = registryOf(kvKeysSource, KEY_HOME_FILES[0]!, 'KV_PREFIX_KEYS', literals);

describe('C5 kv 登记表与 KvSchema 的一致性', () => {
  it('解析器认得了 KvSchema 的全部成员（防静默漏检）', () => {
    // 内容闸门：真的读到了东西，而不是一份空跑断言
    expect(schema.exact.length).toBeGreaterThan(20);
    expect(schema.prefixes.length).toBeGreaterThan(10);
    expect(schema.unsupported).toEqual([]);
  });

  it('KvSchema 与登记表两侧等集（精确键 + 前缀族，双向）', () => {
    const gaps = parityGaps(schema, staticExact, staticPrefixes);
    expect(gaps.schemaExactUnregistered, 'KvSchema 里有、登记表里没登记').toEqual([]);
    expect(gaps.exactNotInSchema, '登记表里有、KvSchema 里没有落库形状').toEqual([]);
    expect(gaps.schemaPrefixUnregistered, 'KvSchema 的前缀模板串没进 KV_PREFIX_KEYS').toEqual([]);
    expect(gaps.prefixNotInSchema, 'KV_PREFIX_KEYS 里的前缀在 KvSchema 没有键位').toEqual([]);
  });

  it('静态读出的登记表 == 运行时真正导出的那几份数组', () => {
    expect([...staticExact].sort()).toEqual([...KV_EXACT_KEYS].sort());
    expect([...staticPrefixes].sort()).toEqual([...KV_PREFIX_KEYS].sort());
    expect(registryOf(kvKeysSource, KEY_HOME_FILES[0]!, 'BACKUP_KV_EXACT_KEYS', literals).sort()).toEqual(
      [...BACKUP_KV_EXACT_KEYS].sort(),
    );
    expect(registryOf(kvKeysSource, KEY_HOME_FILES[0]!, 'BACKUP_KV_PREFIXES', literals).sort()).toEqual(
      [...BACKUP_KV_PREFIXES].sort(),
    );
  });

  it('备份白名单只能是登记表的子集：没登记的键进不了导入通道', () => {
    for (const key of BACKUP_KV_EXACT_KEYS) expect(KV_EXACT_KEYS, key).toContain(key);
    for (const prefix of BACKUP_KV_PREFIXES) expect(KV_PREFIX_KEYS, prefix).toContain(prefix);
  });

  it('正控制：四种漂移各会被对应的差集抓到', () => {
    const drift = parityGaps(
      { exact: ['a', 'gone'], prefixes: ['p:'], unsupported: [] },
      ['a', 'extra'],
      ['q:'],
    );
    expect(drift).toEqual({
      schemaExactUnregistered: ['gone'],
      exactNotInSchema: ['extra'],
      schemaPrefixUnregistered: ['p:'],
      prefixNotInSchema: ['q:'],
    });
  });

  it('正控制：宽索引签名、非 string 插值、空前缀模板串都会记进 unsupported', () => {
    const fake = [
      'export interface KvSchema {',
      '  [key: string]: unknown;',
      '  [key: `a:${number}`]: number;',
      '  [key: ``]: never;',
      '  bare: string;',
      '  [key: `ok:${string}`]: number;',
      '}',
    ].join('\n');
    const parsed = schemaKeysOf(fake);
    // 标识符写法（`bare`）与字符串字面量同属精确键，不算「认不出」
    expect(parsed.exact).toEqual(['bare']);
    expect(parsed.prefixes).toEqual(['ok:']);
    expect(parsed.unsupported).toEqual(['[key: string]', '`a:${number}`', '[key: ``]']);
  });

  it('正控制：登记表被换成不可解析的形态时会抛错而不是放行', () => {
    const fakeLiteralElement = 'export const KV_EXACT_KEYS: readonly string[] = ["app-settings"];';
    expect(() => registryOf(fakeLiteralElement, 'fake.ts', 'KV_EXACT_KEYS', literals)).toThrow(/非标识符元素/);
    const fakeSpread = 'export const KV_EXACT_KEYS: readonly string[] = [...KV_KEY_HISTORY];';
    expect(() => registryOf(fakeSpread, 'fake.ts', 'KV_EXACT_KEYS', literals)).toThrow(/非标识符元素/);
    const fakeShape = 'export const KV_EXACT_KEYS = Array.from(REGISTERED);';
    expect(() => registryOf(fakeShape, 'fake.ts', 'KV_EXACT_KEYS', literals)).toThrow(/不再是「一份数组字面量」/);
    const fakeUnresolved = 'export const KV_EXACT_KEYS: readonly string[] = [KV_KEY_NOT_A_STRING];';
    expect(() => registryOf(fakeUnresolved, 'fake.ts', 'KV_EXACT_KEYS', literals)).toThrow(/不是字符串字面量/);
  });
});
