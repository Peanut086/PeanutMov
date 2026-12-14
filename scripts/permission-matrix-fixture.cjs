/**
 * MX-02 权限与路径兼容矩阵的测试夹具
 *
 * 干什么：在**目标端**造出一棵专门踩路径坑的样片树，并打印「每个文件名考的是什么」的清单，
 * 让矩阵的每一格都能被同一份产物复现——而不是每次现编文件名、下次换了个人就不知道在测什么。
 *
 * 为什么不能只在电脑上造好拷过去：Windows 与 Android 对文件名的容忍度差得很远，而且**同一个
 * 文件名在不同运行时下的结论会反过来**（本机实测，仓库目录同一处）：
 * - 名字末尾带空格时，Node `writeFileSync` 造出来的条目回读仍是 `"… .mp4 "`（尾随空格在盘上），
 *   但换 Python 去 `stat` 这个名直接 `WinError 2 系统找不到指定的文件`；反过来由 Python 写同名，
 *   `os.listdir` 看到的是被截掉尾随空格的 `"… .mp4"`。⇒ 「枚举得到、按名打不开」在 Windows 上
 *   真实存在，且取决于哪个通道落地，所以这一格**不能**拿任一运行时的本机产物当证据（决策 U6）；
 * - 名字含 `"` 在 Windows 上造不出来（实测 ENOENT/EINVAL，随通道而变）；
 * - 大小写不敏感会让 `a.mp4` 与 `A.mp4` 撞成同一个文件（实测 `local` 模式两条只落一条）。
 * 这几类要按目标端自己的文件系统落地才算数。所以：
 * - `adb` 模式：本机只放 ASCII 内容的临时文件，用 `execFileSync` 的参数数组把**原样**路径
 *   交给 adb（不经 shell，绕开引号与分词这两层坑），由设备的 ext4/FUSE 落地；
 *   这一步取证的是「盘上真有这个名字」，不是「我们的代码能处理这个名字」。
 * - `local` 模式：给 Web 端选目录用。造不出来的名字会被跳过并如实打印，不假装成功。
 *
 * 用法：
 *   node scripts/permission-matrix-fixture.cjs manifest
 *   node scripts/permission-matrix-fixture.cjs local  <目标目录>
 *   node scripts/permission-matrix-fixture.cjs adb    <serial> [远端目录]
 *   node scripts/permission-matrix-fixture.cjs verify <serial> [远端目录]
 *
 * 输出：`adb`/`verify` 模式把读数写到 docs/05-测试报告/evidence/mx02-<date>/。
 *
 * 边界（别拿这个脚本证明这些事）：
 * - **不验证播放**。这里造的是合法命名但无有效轨道的占位字节，只够考枚举/身份/路径往返；
 *   播放那几格要人工往根目录放一部真片（本夹具不含有效轨道）。
 * - **不制造「单条不可读」**。外部存储是 FUSE，MuMu 上 `chmod 000` 被静默忽略（`ls -ld` 仍是
 *   `drwxrwxrwx`，见 MuMu 验收报告第 11 条），那一格只能靠「符号链接断掉」或 root，
 *   华为侧未单独取证；矩阵文档里按不可达标注。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const DEFAULT_REMOTE = '/storage/emulated/0/Download/MX02';
const EVIDENCE_ROOT = path.join('docs', '05-测试报告', 'evidence');

/**
 * 样片清单。`name` 是相对根目录的路径（**原样落到盘上**），`bytes` 刻意各不相同，
 * 只有 `same-size-a/b` 两条同尺寸不同内容——那是「只看大小会不会误判成同一集」的考点。
 * `where`: common = 两端都能造；device = 只有设备造得出来（Windows 造不出、会撞车，或换个通道就
 * 按名打不开）。本机（Windows + Node）实测过哪条落在哪一边，写在这一列的 `probe` 里，不靠猜。
 */
const FIXTURES = [
  { name: '中文目录/士兵突击 01.mp4', bytes: 4_096, where: 'common', probe: '中文目录名 + 中文文件名 + 空格' },
  { name: '中文目录/全角：测试〔第01集〕.mkv', bytes: 5_120, where: 'common', probe: '全角标点、方头括号' },
  { name: '特殊字符/井号#百分号%与&号.mp4', bytes: 4_096, where: 'common', probe: 'URL 保留字符：# % &（编码往返最容易出事）' },
  { name: '特殊字符/加号+与@at.mp4', bytes: 6_144, where: 'common', probe: '+ 与 @（常被误当查询串分隔）' },
  { name: 'emoji/🎬电影🍿.mp4', bytes: 4_608, where: 'common', probe: '代理对：UTF-16 长度 ≠ 字节长度' },
  { name: '嵌套/一层/二层/三层/x.mp4', bytes: 3_072, where: 'common', probe: '多层下钻的游标与 relativePath 拼接' },
  { name: '同尺寸/same-size-a.mp4', bytes: 4_096, where: 'common', probe: '与下一条同字节数、内容不同 → 只看大小会误判同一集' },
  { name: '同尺寸/same-size-b.mp4', bytes: 4_096, where: 'common', probe: '同尺寸不同内容（内容指纹的立论场景）' },
  { name: '首尾空格/  前后带空格 .mp4', bytes: 4_096, where: 'common', probe: '决策 U6 的正面：名字保真，不能被 trim 掉（本机实测开头/中段空格留得住）' },
  { name: '首尾空格/尾随点.也要留下 .mp4', bytes: 4_096, where: 'common', probe: '名字中段含点 + 扩展名前含空格' },
  { name: '首尾空格/扩展名后面还有空格.mp4 ', bytes: 4_096, where: 'device', probe: '名字**末尾**带空格：Node 造的条目盘上有尾随空格但别的通道 stat 报 WinError 2，Python 造的直接把空格截掉——扩展名判定的回归就出在这一格' },
  { name: '大小写/同名不同大小写/a.mp4', bytes: 4_096, where: 'device', probe: '与 A.mp4 只差大小写 → 大小写不敏感卷会撞车' },
  { name: '大小写/同名不同大小写/A.mp4', bytes: 4_096, where: 'device', probe: '同上（两条必须同时存在才算考到）' },
  { name: '引号/双引号"和单引号\x27.mp4', bytes: 4_096, where: 'device', probe: '引号：任何走 shell 字符串拼接的通道都会在这里断' },
  { name: `超长名/${'很长的中文目录名'.repeat(8).slice(0, 90)}.mp4`, bytes: 4_096, where: 'common', probe: '单段接近上限的中文名（字节数与字符数不等）' },
];

/** 内容按「路径 + 序号」派生：同尺寸的两条必须真的不同字节 */
function payloadFor(rel, index, bytes) {
  const base = Buffer.alloc(bytes, 0);
  const seed = Buffer.from(`${rel}#${index}`, 'utf8');
  for (let i = 0; i < bytes; i += 1) base[i] = (seed[i % seed.length] + (i % 251)) % 256;
  return base;
}

function adb(serial, args) {
  return execFileSync('adb', ['-s', serial, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 8 << 20,
  });
}

function manifest() {
  const lines = ['# MX-02 样片清单', '', '| 相对路径 | 字节 | 造于 | 考点 |', '|---|---|---|---|'];
  FIXTURES.forEach((f) => {
    lines.push(
      `| \`${f.name}\` | ${f.bytes} | ${f.where === 'common' ? '两端' : '仅设备'} | ${f.probe} |`,
    );
  });
  lines.push('', '另需人工放一部**真实可播**的片进根目录（本夹具不含有效轨道），用于「能扫到也能播」那几格。');
  return lines.join('\n');
}

/** 本机模式：给 Web 选目录用。造不出来的名字逐条如实报告，不静默跳过 */
function buildLocal(targetDir) {
  const created = [];
  const skipped = [];
  FIXTURES.forEach((f, index) => {
    const full = path.join(targetDir, ...f.name.split('/'));
    try {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, payloadFor(f.name, index, f.bytes));
      // 写完后按盘上实际名字核一遍：名字会"偷偷变形"（截掉尾随空格）或跟已有的撞成一条，
      // 这两种都不能算造成功——静默少一条会让后面那格矩阵白测。
      const want = path.basename(f.name);
      const onDisk = fs.readdirSync(path.dirname(full));
      const found = onDisk.find((n) => n.trim() === want.trim());
      if (found !== want) {
        const twin = onDisk.find((n) => n.toLowerCase() === want.toLowerCase() && n !== want);
        skipped.push(
          twin
            ? `${f.name} → 与盘上的 ${JSON.stringify(twin)} 撞成同一条（大小写不敏感卷）`
            : `${f.name} → 盘上是 ${JSON.stringify(found)}`,
        );
        return;
      }
      created.push(f.name);
    } catch (e) {
      skipped.push(`${f.name} → ${e.code || e.message}`);
    }
  });
  return { created, skipped };
}

/** 设备模式：本机临时 ASCII 文件 + 原样远端路径，避开在 Windows 上造非法名这一步 */
function buildAdb(serial, remote) {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'mx02-'));
  const created = [];
  const failed = [];
  try {
    FIXTURES.forEach((f, index) => {
      const tmp = path.join(stage, `padded-${index}.bin`);
      fs.writeFileSync(tmp, payloadFor(f.name, index, f.bytes));
      const remotePath = `${remote.replace(/\/$/, '')}/${f.name}`;
      try {
        adb(serial, ['push', tmp, remotePath]);
        created.push(f.name);
      } catch (e) {
        failed.push(`${f.name} → ${String(e.stderr || e.message).trim().split('\n').pop()}`);
      }
    });
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
  return { created, failed };
}

/** 取证：把设备上枚举到的名字与清单逐条比，打印哪些丢了、哪些被 ROM 归一了 */
function verifyAdb(serial, remote) {
  const listing = adb(serial, ['shell', 'ls', '-1', '-R', remote]);
  // 名字一律按盘上字面参与比较：`ls -1` 一行一个条目，行里的空格就是这一格的考点本身。
  // 这里原先对每行做了 trim()，结果「前导空格」那格恒被判成变形、「尾随空格」那格靠 trim 相等的
  // 兜底冒充命中——分不清是 ROM 归一还是脚本读歪（2026-12-14 批次 D 实测到该缺陷）。
  const lines = listing.split(/\r?\n/).filter((l) => l.length > 0);
  // `ls -R` 的目录标题行是「绝对路径 + 冒号收尾」，夹具名不含 `/` 也不会以 ASCII `:` 收尾（全角：是 U+FF1A），
  // 所以这两条足以只剔标题而不误伤任何被考的名字
  const names = lines.filter((l) => !(l.startsWith('/') && l.endsWith(':')));
  const seen = new Set(names);
  const byTrim = new Map();
  names.forEach((n) => {
    const key = n.trim();
    if (!byTrim.has(key)) byTrim.set(key, []);
    byTrim.get(key).push(n);
  });
  const rows = FIXTURES.map((f) => {
    const base = f.name.split('/').pop();
    const exact = seen.has(base);
    // 字面不命中时，把 trim 后同形的盘上真名带出来：只有「盘上叫什么」才算得出是谁改的名
    const alt = exact ? null : byTrim.get(base.trim()) || null;
    return {
      name: f.name,
      where: f.where,
      exact,
      loose: exact || !!alt,
      actual: exact ? base : alt ? alt.join(' / ') : null,
    };
  });
  return { listing, rows };
}

function main() {
  const [cmd, a, b] = process.argv.slice(2);
  if (cmd === 'manifest') {
    process.stdout.write(`${manifest()}\n`);
    return;
  }
  if (cmd === 'local') {
    if (!a) throw new Error('用法：local <目标目录>');
    const r = buildLocal(a);
    process.stdout.write(`已造 ${r.created.length} 条，未能原样落地 ${r.skipped.length} 条\n`);
    r.skipped.forEach((line) => process.stdout.write(`  跳过 ${line}\n`));
    process.stdout.write('（Web 端请把这个目录选进「本地目录」；尾随空格那一条在 Windows 上换个通道就读不到，属预期，别拿本机当矩阵证据）\n');
    return;
  }
  if (cmd === 'adb') {
    if (!a) throw new Error('用法：adb <serial> [远端目录]');
    const r = buildAdb(a, b || DEFAULT_REMOTE);
    process.stdout.write(`已推 ${r.created.length} 条，失败 ${r.failed.length} 条到 ${b || DEFAULT_REMOTE}\n`);
    r.failed.forEach((line) => process.stdout.write(`  失败 ${line}\n`));
    return;
  }
  if (cmd === 'verify') {
    if (!a) throw new Error('用法：verify <serial> [远端目录]');
    const { listing, rows } = verifyAdb(a, b || DEFAULT_REMOTE);
    const dir = path.join(EVIDENCE_ROOT, `mx02-${new Date().toISOString().slice(0, 10)}`);
    fs.mkdirSync(dir, { recursive: true });
    const out = path.join(dir, 'ls-1-R.json');
    fs.writeFileSync(out, `${JSON.stringify({ remote: b || DEFAULT_REMOTE, listing, rows }, null, 2)}\n`, 'utf8');
    const missing = rows.filter((r) => !r.loose);
    const warped = rows.filter((r) => !r.exact && r.loose);
    process.stdout.write(`原样命中 ${rows.filter((r) => r.exact).length} / ${rows.length}\n`);
    warped.forEach((r) => process.stdout.write(`  归一 ${r.name} → 盘上是 ${JSON.stringify(r.actual)}（ROM 改的名，不是读本改的）\n`));
    missing.forEach((r) => process.stdout.write(`  丢失 ${r.name}（${r.where === 'device' ? '需人工确认是否被 ROM 拒绝' : '本应能造'}）\n`));
    process.stdout.write(`读数已存 ${out}\n`);
    return;
  }
  process.stdout.write(`${manifest()}\n`);
}

try {
  main();
} catch (e) {
  process.stderr.write(`${String(e && e.message ? e.message : e)}\n`);
  process.exitCode = 1;
}
