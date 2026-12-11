/**
 * MX-02 路径与权限保真守卫（批次 D）
 *
 * 四条规则，全部对应本次实测出来的缺口，不是预防性的：
 *
 * 1. **五个读取面都必须「先问权限 + 出错归一」**。改前 `listChildren` 是唯一没做这两件事的：
 *    浏览器抛的 `NotFoundError` 裸回到服务层，撞上 `classifyScanError`「认不出就按缺权限」的
 *    兜底，「这个目录没了」被报成「你去重新授权」；而没问权限就动手，等于在用户没点过
 *    「重新授权」的情况下让浏览器弹系统框（Chrome 只允许在用户手势里弹，后台弹必定被拒）。
 * 2. **名字不许被 trim 掉**。索引里的 `relativePath` 必须还能找回盘上的文件——首尾带空格的
 *    真实文件名一旦被削掉，「扫得到、读不到」就是这么来的。
 * 3. **原生端不做目录改名重绑（决策 V1/C1）**，所以那处按 `rootDoc + "/" + path` 兜底拼
 *    documentId 的代码是已知限制的唯一落点。基线只减不增：多一处就等于多一个改名即失效的根。
 * 4. **`revoked` 的救回入口必须在这张面板上**（决策 V1 + 入口可达性）：修复 X 的按钮不能被 X
 *    本身挡住——状态是 `revoked` 时若没有那颗按钮，用户唯一的出路就是删根重加，等于清片库。
 *
 * 每条规则都配**正控制**（同一段人造代码必须能抓到违规），防止正则退化成永真断言。
 * 计数口径与 `capabilityGuard.spec.ts` 一致：按文本出现次数算，刻意的粗口径。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

// happy-dom 下 import.meta.url 不是 file: 协议，取进程工作目录（vitest 以仓库根启动）。
const ROOT = process.cwd();

const WEB_BRIDGE = 'src/native/localFs.web.ts';
const BRIDGE = 'src/native/localFs.ts';
const SCAN_SERVICE = 'src/services/localScanService.ts';
const ROOT_SERVICE = 'src/services/localRootService.ts';
const ROOT_SHEET = 'src/components/settings/LocalRootSheet.vue';
const JAVA_PLUGIN = 'android/app/src/main/java/com/qoder/cinema/LocalRootsPlugin.java';

function read(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf8');
}

/** 顶层函数体：从 `marker` 到下一个顶格 `}`（够短，用来把断言限定在一个函数里） */
function sliceFn(source: string, marker: string): string {
  const start = source.indexOf(marker);
  if (start < 0) return '';
  const end = source.indexOf('\n}', start);
  return end < 0 ? source.slice(start) : source.slice(start, end);
}

/** 取出 provider 对象里某个方法的源码段：从 `async NAME(` 到下一个 `  async ` 或文件尾 */
function providerMethod(source: string, name: string): string {
  const start = source.indexOf(`  async ${name}(`);
  if (start < 0) return '';
  const rest = source.slice(start + `  async ${name}(`.length);
  const next = rest.search(/\n {2}async /);
  return next < 0 ? rest : rest.slice(0, next);
}

/** 需要「先问权限 + 出错归一」的读取面（`probe` 刻意不在内：它的工作就是报权限状态） */
const READING_SURFACES = ['listChildren', 'readSample', 'readImage', 'readFileBytes', 'resolvePlayableUri'];

/** 规则 3 的存量基线：原生端 documentId 的 `rootDoc + "/"` 拼接处数 */
const JAVA_TREE_CONCAT_BASELINE = 1;

describe('MX-02 路径与权限保真守卫', () => {
  it('扫到了源码文件（防目录移动后静默空跑）', () => {
    expect(read(WEB_BRIDGE)).toContain('webLocalFsProvider');
    expect(read(ROOT_SHEET)).toContain('local-root');
  });

  it('五个读取面各自都先问权限、且失败都过错误归一', () => {
    const source = read(WEB_BRIDGE);
    const missing = READING_SURFACES.filter((name) => {
      const body = providerMethod(source, name);
      return !body.includes('await assertReadable(handle)') || !body.includes('rethrowAsCode(e)');
    });
    expect(missing, `这些读取面漏了权限前置或错误归一：${missing.join(', ')}`).toEqual([]);
  });

  it('正控制：把任一面拆掉前置，规则就会抓到它', () => {
    const source = read(WEB_BRIDGE);
    const stripped = source.replace('    await assertReadable(handle);\n', '\n');
    const missing = READING_SURFACES.filter((name) => {
      const body = providerMethod(stripped, name);
      return !body.includes('await assertReadable(handle)') || !body.includes('rethrowAsCode(e)');
    });
    expect(missing).toEqual(['listChildren']);
    // 方法名写错时 `providerMethod` 返回空串：空串也算「漏」，规则不会因此静默放行
    expect(providerMethod(source, 'readNothingAtAll')).toBe('');
  });

  it('桥层不拿 trim 过的名字当输出（决策 U6）', () => {
    const source = read(BRIDGE);
    // 允许 `if (!name.trim()) continue;`：trim 只用于判空
    expect((source.match(/name:\s*name\.trim\(\)/g) ?? []).length).toBe(0);
    expect(source).toContain('if (!name.trim()) continue;');
  });

  it('正控制：把 trim 塞回输出字段就会被抓到', () => {
    const broken = 'out.push({ name: name.trim(), documentId: null });';
    expect((broken.match(/name:\s*name\.trim\(\)/g) ?? []).length).toBe(1);
  });

  it('换绑只动句柄与时间戳，根身份字段一律不写（决策 V1 的代价边界）', () => {
    const body = sliceFn(read(ROOT_SERVICE), 'async function tryRebindHandle(');
    // 写入对象必须整行照抄这一句：一旦有人往里加 `id` / `uri`，旧根的索引、进度、
    // 作品投影当场成孤儿，用户手里的深链也跟着失效。
    expect(body).toContain('{ ...fresh, handle, updatedAt: Date.now() }');
  });

  it('正控制：换绑时顺手改 uri 就会被抓到', () => {
    const broken = 'const next: LocalRootRecord = { ...fresh, uri, handle, updatedAt: Date.now() };';
    expect(broken).not.toContain('{ ...fresh, handle, updatedAt: Date.now() }');
  });

  it('扫描侧用原名拼路径，但扩展名判定仍自带 trim（决策 U6 的两半）', () => {
    const source = read(SCAN_SERVICE);
    const plan = sliceFn(source, 'function planPage(');
    // 拼路径用原名：一旦有人把 trim 塞回来，索引与盘上名字就分叉
    expect(plan).toContain('joinRelPath(dir.path, name)');
    expect(plan).not.toContain("const name = (entry.name ?? '').trim()");
    // 但扩展名那一格必须继续 trim，否则 `异形.mp4 ` 的 ext 成 `mp4 ` → 被白名单误丢
    expect(sliceFn(source, 'function extOfName(')).toContain('.trim()');
  });

  it('正控制：拼路径那行改成 trim 过的名字就会被抓到', () => {
    const broken = 'function planPage(dir, page) {\n  const name = (entry.name ?? \'\').trim();\n  const path = joinRelPath(dir.path, name);\n}';
    expect(broken).toContain("const name = (entry.name ?? '').trim()");
  });

  it('原生端 documentId 的路径兜底拼接没有扩散（C1 不做的代价被钉住）', () => {
    const count = (read(JAVA_PLUGIN).match(/rootDoc \+ "\/" \+/g) ?? []).length;
    expect(
      count,
      `SAF 的 documentId 兜底拼接从 ${JAVA_TREE_CONCAT_BASELINE} 处变成 ${count} 处。` +
        '目录改名/移动后这条拼出来的 id 就取不到东西（MX-02 已知限制）。新增一处前先想清楚。',
    ).toBeLessThanOrEqual(JAVA_TREE_CONCAT_BASELINE);
  });

  it('正控制：多一处拼接就会被抓到', () => {
    const broken = 'String a = rootDoc + "/" + path;\nString b = rootDoc + "/" + other;';
    expect((broken.match(/rootDoc \+ "\/" \+/g) ?? []).length).toBeGreaterThan(JAVA_TREE_CONCAT_BASELINE);
  });

  it('`revoked` 的救回入口在这张面板上，且文案按端分档（决策 V1/V2）', () => {
    const source = read(ROOT_SHEET);
    expect(source).toContain("record.state === 'revoked'");
    expect(source).toContain('localRootService.ensureRootAccess');
    // Web 的 revoked 只能重新指认目录，写「重新授权」等于骗用户点了没反应
    expect(source).toContain('重新选择该目录');
  });

  it('正控制：把 revoked 从按钮条件里摘掉就会被抓到', () => {
    const broken = `
      <button v-if="record.state === 'needs_action'" @click="reauthorize(record)">
        {{ reauthorizeLabel(record) }}
      </button>
      function reauthorizeLabel(record: LocalRootRecord): string {
        return record.platform === 'web' && record.state === 'gone' ? '重新授权' : '重新选择该目录';
      }
    `;
    expect(broken).not.toContain("record.state === 'revoked'");
    expect(broken).not.toContain('localRootService.ensureRootAccess');
  });

  it('残留授权只有显形 + 手动清理两条路，绝不在加载时自动放开（决策 V2）', () => {
    const source = read(ROOT_SHEET);
    // `load()` 里只允许读台账；放开必须走 clearOrphans（不可逆动作要有确认面）
    const load = source.slice(source.indexOf('async function load('), source.indexOf('async function run('));
    expect(load).toContain('listOrphanGrants');
    expect(load).not.toContain('dropOrphanGrants');
  });

  it('正控制：把自动清理塞进 load 就会被抓到', () => {
    const broken = 'async function load() { orphans.value = await localRootService.listOrphanGrants(); await localRootService.dropOrphanGrants(); }';
    expect(broken.slice(broken.indexOf('async function load('))).toContain('dropOrphanGrants');
  });
});
