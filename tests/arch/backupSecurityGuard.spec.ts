/**
 * 备份安全守卫（BK-03 批次 A）
 *
 * 与 `relinkBackupGuard` / `progressWriteGuards` 同一类测试：钉的是「以后谁都不许这样改」，
 * 而不是某个函数的返回值。批次 A 收口的三处泄露都是**回归即失效、但代码照样跑得通**的形态：
 *
 * 1. **备份加密状态不得随备份走**（决策 D1）。校验块是口令的 PBKDF2 派生物，拿到备份即可
 *    离线爆破；更要紧的是派生密钥不在备份里，旧备份盖掉新机的 salt/校验块只会得到「界面显示
 *    已加密、定时备份抛 `E_INVALID_STATE`」的假开启。导出侧剔除 + 导入侧跳过，两道都要在。
 * 2. **源根地址也要过凭据参数剔除**（决策 D2）。此前 `baseUrl` 只被扫描计数、不清理，
 *    订阅把 `?token=` 留在根地址里就会原样写进「不含凭据」的备份。规则 ⑩ 是同一口径的
 *    补充收口：收藏 / 历史 / 片单条目的 `posterUrl` 也是源给的签名直链。
 * 3. **kv 备份白名单永不含凭据/元数据键**。白名单是「导入侧照单全收」的通道，列进
 *    `backup-encryption-key` 这类键等于把恢复变成任意凭据写入通道。
 *
 * 每条都配**正控制**：同一套扫描必须能在人造代码里抓到违规，防止正则退化成永真断言。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

// happy-dom 下 import.meta.url 不是 file: 协议，取进程工作目录（vitest 以仓库根启动）。
const ROOT = process.cwd();
const BACKUP_SOURCE = 'src/services/backupService.ts';
const KV_KEYS_SOURCE = 'src/db/kvKeys.ts';
const WORKER_SOURCE = 'src/workers/backupParse.worker.ts';
const WORKER_CLIENT_SOURCE = 'src/services/backupParseWorkerClient.ts';
const PARSE_SOURCE = 'src/services/backupParse.ts';
const STREAM_SOURCE = 'src/services/backupStream.ts';
/** B5（2026-12-21）：类型契约按域拆文件，本守卫要的那几个接口都在下载备份域 */
const TYPES_SOURCE = 'src/types/backup.ts';

function sourceOf(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf8');
}

/** 去掉块注释与行注释：注释里出现 `encryptionSalt` 不算实现（本批的说明文字很长） */
function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/**
 * 取 `name` **声明处**配对的函数体（按括号深度而不是行号）。
 *
 * 三处坑（批次 D 撞上的）：
 * - 只认 `function name` / `const name`：调用点 `collectBackup(false, { localFullIndex: false })`
 *   的那个花括号是入参对象，抓到它就把一段字面量当成了函数体，断言于是静默空跑；
 * - 先配对圆括号再找花括号：签名里的内联类型（`opts?: { skipSnapshot?: boolean }`）也带花括号；
 * - 圆括号之后还要跨过**返回类型**里的对象字面量（`): Promise<{ taken: boolean }> {`），
 *   判据是按尖括号深度过滤：尖括号没闭合时遇到的花括号都属于类型，不是函数体的起点。
 */
function bodyOf(text: string, name: string): string {
  const pattern = new RegExp(`\\b(?:function|const)\\s+${name}\\b`, 'g');
  /** 从 `from` 的花括号配到它的闭合花括号，返回闭合下标；配不上返回 -1 */
  const closeBrace = (text_: string, from: number): number => {
    let depth = 0;
    for (let i = from; i < text_.length; i += 1) {
      if (text_[i] === '{') depth += 1;
      else if (text_[i] === '}') {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
    return -1;
  };
  for (const matched of text.matchAll(pattern)) {
    const rest = text.slice(matched.index);
    const open = rest.indexOf('(');
    if (open < 0) continue;
    let depth = 0;
    let close = -1;
    for (let i = open; i < rest.length; i += 1) {
      if (rest[i] === '(') depth += 1;
      else if (rest[i] === ')') {
        depth -= 1;
        if (depth === 0) {
          close = i;
          break;
        }
      }
    }
    if (close < 0) continue;
    // 圆括号之后到函数体之间可能夹着返回类型：`Promise<{ a: b }>` 的那个花括号在尖括号里，
    // 按尖括号深度跳过它，才不会把一段类型当成实现来断言。
    let angle = 0;
    let cursor = -1;
    for (let i = close + 1; i < rest.length; i += 1) {
      const ch = rest[i];
      if (ch === '<' && rest[i + 1] !== '=') angle += 1;
      else if (ch === '>' && rest[i - 1] !== '=') angle = Math.max(0, angle - 1);
      else if (ch === '{' && angle === 0) {
        cursor = i;
        break;
      } else if (ch === ';' && angle === 0) break;
    }
    if (cursor < 0) continue;
    const end = closeBrace(rest, cursor);
    if (end >= 0) return rest.slice(0, end + 1);
  }
  throw new Error(`找不到 ${name} 的函数体`);
}

/** 取 `const NAME = [...]` 的字面成员 */
function arrayLiteralOf(text: string, name: string): string[] {
  const matched = new RegExp(`\\b${name}\\s*(?::\\s*readonly[^=]*)?=\\s*\\[([\\s\\S]*?)\\]`).exec(text);
  if (!matched) throw new Error(`找不到 ${name} 的声明`);
  return [...matched[1].matchAll(/'([^']*)'|([A-Za-z_][A-Za-z0-9_]*)/g)]
    .map((m) => m[1] ?? m[2])
    .filter((token) => token !== 'readonly');
}

const ENCRYPTION_KEYS = ['encryptionEnabled', 'encryptionSalt', 'encryptionVerifier'] as const;

describe('备份安全守卫（BK-03 批次 A）', () => {
  const source = withoutComments(sourceOf(BACKUP_SOURCE));

  it('扫到了目标文件（防目录移动后静默空跑）', () => {
    expect(source).toContain('function redactSettings');
    expect(source).toContain('function settingsRestorePatch');
  });

  it('① 导出侧无条件剔除加密三格，且设置只能走 redactSettings', () => {
    const body = bodyOf(source, 'redactSettings');
    for (const key of ENCRYPTION_KEYS) {
      expect(body).toMatch(new RegExp(`\\b${key}\\s*:`));
    }
    // 三格的剔除不能在 `if (includeCredentials)` 那一支里——那样等于按勾选放行
    expect(body).not.toMatch(/if\s*\(\s*!?includeCredentials\s*\)\s*\{[\s\S]{0,120}encryptionSalt/);
    // 唯一的设置出口：`collectBackup` 里那句 `settings:` 必须调 redactSettings，不再有裸 `settingsForBackup`
    const collect = bodyOf(source, 'collectBackup');
    const settingsLine = /settings:\s*([^\n]*)/.exec(collect);
    expect(settingsLine, 'collectBackup 里找不到 settings 赋值').not.toBeNull();
    expect(settingsLine?.[1]).toContain('redactSettings(');
  });

  it('正控制：把剔除改成按 includeCredentials 分支会被抓到', () => {
    const fake = `function redactSettings(settings, includeCredentials) {
      if (includeCredentials) { return settings; }
      return { ...settings, backup: { encryptionSalt: null, encryptionVerifier: null } };
    }`;
    const body = bodyOf(fake, 'redactSettings');
    // 少了 encryptionEnabled，且整段剔除被关进「按勾选」那一支
    expect(ENCRYPTION_KEYS.some((key) => !new RegExp(`\\b${key}\\s*:`).test(body))).toBe(true);
    expect(/if\s*\(\s*!?includeCredentials\s*\)\s*\{[\s\S]{0,120}encryptionSalt/.test(body)).toBe(true);
  });

  it('② 导入侧同样跳过加密三格（旧备份带着它也盖不掉本机口令）', () => {
    const body = bodyOf(source, 'settingsRestorePatch');
    expect(body).toMatch(/BACKUP_DEVICE_LOCAL_KEYS/);
    expect(body).toMatch(/delete\s+nextBackup\[key\]/);
    const declared = arrayLiteralOf(source, 'BACKUP_DEVICE_LOCAL_KEYS');
    for (const key of ENCRYPTION_KEYS) expect(declared).toContain(key);
    // 摘掉而非写默认值：写成 false 会把本机已开启的加密状态判成关闭
    expect(body).not.toMatch(/backup[^;]{0,40}encryptionEnabled\s*:\s*(false|null)/);
  });

  /** BK-03 批次 B（决策 D3）：排除清单是根 uri 的哈希，属 BK-02 决策 U1 禁止出门的身份面 */
  it('⑤ 排除清单两侧都不出门：导出清空、导入跳过', () => {
    const body = bodyOf(source, 'redactSettings');
    expect(body).toMatch(/excludedRootIds\s*:\s*\[\s*\]/);
    expect(arrayLiteralOf(source, 'BACKUP_DEVICE_LOCAL_KEYS')).toContain('excludedRootIds');
  });

  it('正控制：把排除清单原样写进备份会被抓到', () => {
    const fake = 'function redactSettings(settings) { return { ...settings, backup: { encryptionSalt: null } }; }';
    expect(/excludedRootIds\s*:\s*\[\s*\]/.test(bodyOf(fake, 'redactSettings'))).toBe(false);
  });

  /**
   * BK-03 批次 C（需求 ③）：导入之后的旁路步骤必须逐个进报告。
   *
   * 这里按**整文件**扫而不是抠 `importData` 的函数体：它是 `backupService` 的对象方法，
   * `bodyOf` 只认 `function` / `const` 声明，抠不到。
   */
  it('⑥ importData 的旁路步骤都落到报告里，且失败原因取底层那句', () => {
    expect(source).toMatch(/steps:\s*REPORT_STEP_KEYS\.map\(/);
    expect(source).toMatch(/signpost:\s*signpostOf\(normalized\)/);
    expect(source).toMatch(/\bdroppedRows,/);
    // 五处旁路：快照、设置回落、投影重建、标记搬表、提醒对账
    for (const name of ['snapshotDetail', 'settingsDetail', 'projectionDetail', 'skipMarkDetail', 'remindersDetail']) {
      expect(source, `报告里缺少 ${name}`).toContain(name);
    }
    // 提醒对账必须 await：`void ...catch(logger.warn)` 就是批次 C 之前的形态
    expect(source).not.toMatch(/void\s+reminderService\.reconcile\s*\(/);
    // 失败文案走 reasonOf（`toAppError(e).message` 会把底层原因折成泛化文案）
    for (const label of ['设置恢复失败', '投影重建失败', '旧格式标记搬表失败', '快照未留下']) {
      // 反引号在模板串里要转义，改用普通字符串拼正则
      expect(source, `${label} 的原因没走 reasonOf`).not.toMatch(
        new RegExp(label + '[^`]*toAppError\\(e\\)\\.message'),
      );
    }
  });

  it('正控制：把提醒对账改回 fire-and-forget 会被抓到', () => {
    const fake = 'async function importData() { void reminderService.reconcile().catch(() => {}); return { steps: [] }; }';
    expect(/void\s+reminderService\.reconcile\s*\(/.test(fake)).toBe(true);
    expect(/steps:\s*REPORT_STEP_KEYS\.map\(/.test(fake)).toBe(false);
  });

  it('⑦ 报告六段的键与类型里的联合一致（加段要同时改两处）', () => {
    const matched = /^\s*const REPORT_STEP_KEYS = \[([^\]]*)\]/m.exec(source);
    expect(matched, '找不到 REPORT_STEP_KEYS 的声明').not.toBeNull();
    const listed = matched![1]
      .split(',')
      .map((token) => token.trim().replace(/'/g, ''))
      .filter(Boolean);
    expect(listed).toEqual(['snapshot', 'settings', 'workHistory', 'skipMarks', 'reminders', 'relink']);
    const declared = /interface BackupReportStep \{[\s\S]*?\n\}/.exec(sourceOf(TYPES_SOURCE))?.[0] ?? '';
    for (const key of listed) expect(declared, `BackupReportStep 里少了 ${key}`).toContain(`'${key}'`);
  });

  it('正控制：类型里漏一段会被抓到', () => {
    const fake = "interface BackupReportStep {\n  key: 'snapshot' | 'settings';\n}";
    expect(fake).toContain("'snapshot'");
    expect(fake).not.toContain("'relink'");
  });

  it('正控制：把三格写回默认值而不是删键，会被抓到', () => {
    const fake = `function settingsRestorePatch(settings) {
      const patch = { ...settings };
      patch.backup = { ...patch.backup, encryptionEnabled: false };
      return patch;
    }`;
    expect(/backup[^;]{0,40}encryptionEnabled\s*:\s*(false|null)/.test(fake)).toBe(true);
  });

  it('③ 源脱敏必须覆盖 baseUrl（决策 D2）', () => {
    const body = bodyOf(source, 'redactSource');
    expect(body).toMatch(/baseUrl:\s*stripSensitiveQuery\(/);
  });

  it('正控制：漏掉 baseUrl 的源脱敏会被抓到', () => {
    const fake = 'function redactSource(source) { return { ...source, headers: redactHeaders(source.headers) }; }';
    expect(/baseUrl:\s*stripSensitiveQuery\(/.test(fake)).toBe(false);
  });

  /**
   * 决策 D2 同口径的补充收口：三域海报直链（收藏 / 历史 / 片单条目）。
   *
   * 漏掉任何一域都不报错、不出空界面，只是备份里多带一枚签名参数——分享出去才知道。
   * 所以这里按**出口**断言：`collectBackup` 的三处赋值都必须过 `redactPosterUrls`，
   * 而不是只在某个用例里断一次返回值。
   */
  it('⑩ 三域 posterUrl 都过凭据参数剔除，且过的是同一把 stripSensitiveQuery', () => {
    const collect = bodyOf(source, 'collectBackup');
    for (const field of ['favorites', 'history']) {
      expect(collect, `collectBackup 里 ${field} 没过 redactPosterUrls`).toMatch(
        new RegExp(`${field}:\\s*redactPosterUrls\\(${field},\\s*includeCredentials\\)`),
      );
    }
    expect(collect).toMatch(/items:\s*redactPosterUrls\(collections\.items,\s*includeCredentials\)/);
    const body = bodyOf(source, 'redactPosterUrls');
    expect(body).toMatch(/posterUrl:\s*row\.posterUrl\s*\?\s*stripSensitiveQuery\(row\.posterUrl\)/);
    // 勾选「包含凭据」那一支必须原样返回，否则「含凭据」的备份语义就变了
    expect(body).toMatch(/if\s*\(\s*includeCredentials\s*\)\s*return rows/);
  });

  it('正控制：只过收藏、漏掉历史与片单条目，会被抓到', () => {
    const fake = `async function collectBackup(includeCredentials) {
      return { favorites: redactPosterUrls(favorites, includeCredentials), history, collections };
    }`;
    const body = bodyOf(fake, 'collectBackup');
    expect(/favorites:\s*redactPosterUrls\(favorites,\s*includeCredentials\)/.test(body)).toBe(true);
    expect(/history:\s*redactPosterUrls\(history,\s*includeCredentials\)/.test(body)).toBe(false);
    expect(/items:\s*redactPosterUrls\(collections\.items,\s*includeCredentials\)/.test(body)).toBe(false);
  });

  it('④ kv 备份白名单永不含凭据与备份自身元数据', () => {
    const kv = withoutComments(sourceOf(KV_KEYS_SOURCE));
    const exact = arrayLiteralOf(kv, 'BACKUP_KV_EXACT_KEYS');
    const prefixes = arrayLiteralOf(kv, 'BACKUP_KV_PREFIXES');
    const FORBIDDEN = /encryption|backup-index|backup-pre-import|backup-file|relink|app-settings|settings/;
    const hits = [...exact, ...prefixes].filter((token) => FORBIDDEN.test(token));
    expect(hits).toEqual([]);
    // 白名单不是空的（空数组会让这条断言永真）
    expect(exact.length + prefixes.length).toBeGreaterThanOrEqual(3);
  });

  it('正控制：把加密密钥键加进白名单会被抓到', () => {
    const fake = "export const BACKUP_KV_EXACT_KEYS: readonly string[] = ['backup-encryption-key', KV_KEY_IMPORT_RECORDS];";
    expect(arrayLiteralOf(fake, 'BACKUP_KV_EXACT_KEYS').filter((t) => /encryption/.test(t))).toEqual([
      'backup-encryption-key',
    ]);
  });

  /**
   * BK-03 批次 D（决策 D7）：快照的三条口径全是「关掉照样跑」的形态——
   * 吃全量索引会把上百 MB 塞进 kv（且这份索引不在备份里，没人负责清）；不随备份加密
   * 等于给「已加密」的备份留了个明文后门；覆盖导入不因快照失败而中止，就把唯一不可逆
   * 的操作变成了没有退路的操作。双槽滚动同理：只留最新一份时，连手滑两次就退不回去。
   */
  it('⑧ 快照走 referenced 口径、随备份加密、覆盖模式下失败即阻断、双槽滚动', () => {
    const body = bodyOf(source, 'capturePreImportSnapshot');
    expect(body).toMatch(/collectBackup\(false,\s*\{\s*localFullIndex:\s*false\s*\}\)/);
    expect(body).toMatch(/encryptBackupText\(/);
    expect(body).toMatch(/if\s*\(\s*blocking\s*\)/);
    expect(body).toMatch(/KV_KEY_BACKUP_PRE_IMPORT_PREV/);
    // 回退链路自己不能再留快照，否则一次失手就把救命副本换成坏状态。
    // `restorePreImportSnapshot` 是 `backupService` 的对象方法，`bodyOf` 只认函数/常量声明，这里就地抠方法体。
    const restore = /async restorePreImportSnapshot\([\s\S]*?\n  \},/.exec(source)?.[0] ?? '';
    expect(restore).not.toBe('');
    expect(restore).toMatch(/skipSnapshot:\s*true/);
  });

  /**
   * BK-03 批次 E（决策 D8 档 1）+ 第 5 条（分块读取）：解析卸载到 Worker，但只许存在一份实现。
   *
   * Worker 里再写一遍 `JSON.parse` + 摘要 + 归一化，就是给同一份备份准备了两套判据——
   * 主线程放行、Worker 拒收（或反之）这种分裂只有在这条链被写出来的那天才会被发现。
   * 另一半约束是「Worker 不许把数据层拖进它的上下文」：写库永远发生在主线程的事务里（§3.4）。
   *
   * 分块臂另加的四条都指向同一个失效形态「代码照样跑、备份却换了一种判法」：尾部（摘要 +
   * 归一化）只许留在 `backupParse` 一处；体积门槛与「能不能分块」两道闸要在；扫描器读不懂时
   * 要交回一次性读取而不是自己下结论；摘要不符要在流式臂里重读一遍。
   */
  it('⑨ 备份解析走 Worker，主线程留同一份兜底，Worker 不许带数据层', () => {
    const worker = withoutComments(sourceOf(WORKER_SOURCE));
    const client = withoutComments(sourceOf(WORKER_CLIENT_SOURCE));
    const parse = withoutComments(sourceOf(PARSE_SOURCE));
    const stream = withoutComments(sourceOf(STREAM_SOURCE));
    expect(worker).toContain('parseBackupFile');
    expect(worker).not.toMatch(/JSON\.parse\s*\(/);
    for (const forbidden of ['@/db/index', '@/db/repositories/', '@/native/', '@capacitor/']) {
      expect(worker, `Worker 引入了 ${forbidden}`).not.toContain(forbidden);
      expect(client, `Worker 客户端引入了 ${forbidden}`).not.toContain(forbidden);
      expect(stream, `分块扫描器引入了 ${forbidden}`).not.toContain(forbidden);
    }
    // 拿不到 Worker 的环境（happy-dom、旧 WebView、构造被 CSP 挡下）必须给 null 而不是抛
    expect(client).toMatch(/typeof Worker === 'undefined'\)\s*return null/);
    // 接线三件：派发、Worker 自身故障时回落主线程、用完释放（一次导入一个 Worker，不留常驻）
    expect(source).toMatch(/acquireBackupParseWorker\(\)/);
    expect(source).toMatch(/parseBackupFile\(file\)/);
    expect(source).toMatch(/worker\.dispose\(\)/);
    // 两条臂收在同一个入口里，Worker 与主线程不可能各走一路；小文件与读不了块的文件走老路
    expect(parse).toMatch(/await readJsonStream\(byteSourceOf\(file\)/);
    expect(parse).toMatch(/return parseBackupText\(await readBackupFileText\(file\)\)/);
    expect(parse).toMatch(/file\.size >= min && canStreamFile\(file\)/);
    // 摘要不符在流式臂里必须重读：把解析器的问题报成「文件被改动过」，用户就白丢一份好备份
    expect(parse).toMatch(/e instanceof BackupStreamFallback \|\| \(e instanceof AppError && e\.code === 'E_PARSE'\)/);
    // 扫描器只管定界与取值；尾部若被复制一份，两条臂就会各有各的判法
    expect(stream).not.toMatch(/verifyBackupDigest|normalizeBackupFile|digestInputOf/);
    expect(stream).toMatch(/Object\.defineProperty\(target, key/);
  });

  it('正控制：Worker 里自带一套解析 / 引进数据层，会被抓到', () => {
    const fake = "import { kvRepo } from '@/db/repositories/kvRepo'; ctx.onmessage = () => { const raw = JSON.parse(text); post(raw); };";
    const cleaned = withoutComments(fake);
    expect(/JSON\.parse\s*\(/.test(cleaned)).toBe(true);
    expect(cleaned).toContain('@/db/repositories/');
  });

  it('正控制：分块臂漏掉门槛、或自己复制一份尾部，会被抓到', () => {
    const noGate = 'async function parseBackupFile(file) { return finish(await readJsonStream(byteSourceOf(file))); }';
    expect(/file\.size >= min && canStreamFile\(file\)/.test(noGate)).toBe(false);
    const tailDuplicated =
      "async function readJsonStream(src) { await verifyBackupDigest(raw, 'file'); return normalizeBackupFile(raw); }";
    expect(/verifyBackupDigest|normalizeBackupFile/.test(tailDuplicated)).toBe(true);
    const noRetry = 'try { await readJsonStream(src); } catch (e) { if (e instanceof BackupStreamFallback) fallback(); }';
    expect(/e instanceof BackupStreamFallback \|\| \(e instanceof AppError && e\.code === 'E_PARSE'\)/.test(noRetry)).toBe(false);
  });

  it('正控制：把快照改成明文常存 / 吃全量索引 / 失败不阻断，会被抓到', () => {
    const fake = `function capturePreImportSnapshot(reason, blocking) {
      const text = await serializeBackup(await collectBackup(false, { localFullIndex: true }));
      await kvRepo.set(KV_KEY_BACKUP_PRE_IMPORT, { createdAt: Date.now(), reason, text });
      return { taken: true, detail: null };
    }`;
    const body = bodyOf(fake, 'capturePreImportSnapshot');
    expect(/collectBackup\(false,\s*\{\s*localFullIndex:\s*false\s*\}\)/.test(body)).toBe(false);
    expect(/encryptBackupText\(/.test(body)).toBe(false);
    expect(/if\s*\(\s*blocking\s*\)/.test(body)).toBe(false);
    expect(/KV_KEY_BACKUP_PRE_IMPORT_PREV/.test(body)).toBe(false);
  });
});
