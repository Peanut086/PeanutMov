/**
 * 进度写入面守卫（HI-03 批次 D）
 *
 * 与 `layerBoundaries.spec.ts` / `lifecycleGuards.spec.ts` 同一类测试：断言不落在某个函数上，
 * 而落在「以后谁都不许这样写」上。这里守的是 HI-03 花四个批次换来的五条口径，
 * 每一条都是**回归即失效**的那种——代码看着没问题，冲突语义却已经悄悄丢了：
 *
 * 1. **两张进度表 + 历史表的写入口枚举在白名单内**（`WRITE_SURFACE_BASELINE`，全 `src` 扫描）。
 *    统一编排点（`savePlaybackProgress`）与「备份 merge 新者胜」之所以成立，是因为写只有这几个口子；
 *    谁再从视图/服务里直接 `putGuarded`/`deleteByRoot`，闸门与保留语义就绕过他了。
 *    口径**只减不增**：新增一条即红，删掉一条也红（逼着同步清单）。
 * 2. **备份合并分支不许裸覆盖进度**：`.saveMany(` 只许出现在 `else`（覆盖模式）那一行。
 *    合并走裸 `saveMany` 就是拿另一台机器的旧位置盖掉本机新进度——批次 B 修的正是它。
 * 3. **`purgeRoot` 只标不删**：src 里不许再出现 `playbackProgressRepo.deleteByRoot`，
 *    `purgeRoot` 体里必须出现 `markAvailability(`。删行会把「看到第 40 分钟」这个唯一事实一起销毁
 *    （决策 U4），重挂后连借位的对象都不剩。同名的 `localWorksRepo.deleteByRoot` 是**该照旧删**的
 *    作品投影死账，所以口径只盯进度表那一族。
 * 4. **`recordProgress` 只在编排点内被调**：src 里出现第二处调用点，就意味着又开了一条
 *    绕过双写口径的旁路（历史那一跳会被漏掉，「继续观看」与版本表从此不一致）。
 * 5. **采样时刻要穿到两跳**：`usePlayerController` 交给编排点的那一份实参里，
 *    版本跳与历史跳各得一个 `takenAt`（决策 U1）。少一个，那一跳就退化成「按落库时刻判」，
 *    并发时变成谁先落盘谁赢——正是批次 A 要防的形态。
 *
 * 每条规则都配一条**正控制**：同一套扫描函数必须能在人造代码里抓到违规，防止正则退化成永真断言。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { describe, expect, it } from 'vitest';

// happy-dom 下 import.meta.url 不是 file: 协议，取进程工作目录（vitest 以仓库根启动）。
const ROOT = process.cwd();
const SRC = join(ROOT, 'src');

/** 注释里写的「以前这里是 deleteByRoot」不该被当成调用点，扫描前先摘掉 */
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

/** 仓储自己的定义文件（`saveVia`/`putVia` 那些）与迁移脚本不参与消费面统计 */
const REPO_OWN_FILES = new Set([
  'src/db/repositories/historyRepo.ts',
  'src/db/repositories/playbackProgressRepo.ts',
  'src/db/migrations.ts',
  'src/db/db.ts',
]);

/** 两张进度表 + 历史表的**写**方法名；读方法不进守卫（读法再多也不改变冲突语义） */
const WRITE_METHODS = new Set([
  'clear',
  'deleteByOrigin',
  'deleteByRoot',
  'markAvailabilityByRoot',
  'putGuarded',
  'remove',
  'removeBySource',
  'removeMany',
  'save',
  'saveGuarded',
  'saveMany',
  'saveManyGuarded',
  'saveManyNewestWins',
]);

const REPO_CALL = /\b(historyRepo|playbackProgressRepo)\.([a-zA-Z]+)\s*\(/g;

/**
 * 现存写入口（`文件 :: 仓库.方法`）。加一条得先说清「为什么不能收进服务层」：
 * `settingsService` 那两条是「清空全部数据」的卸载路径，`backupService` 那五条是备份导入本身，
 * `historyService.restore` 是撤销删除（用户的显式动作，刻意不套陈旧闸门）。
 *
 * HI-01 批次 C 的 `workHistoryService` 四条与 `restore` 同族，都是「撤销整组删除」这一件事的两面：
 * 删卡片是在一个事务里连删 `history` / `playbackProgress` / `workHistory` 三张表（`removeMany`），
 * 撤销就得把同一份快照原样放回去（`saveMany`）。这里不套陈旧闸门：快照是删除那一刻读到的本机事实，
 * 行又刚被删掉，套闸门等于让「撤销」在删完后任何一次写之后永久失效；也不走新者胜——被删的行已不在库里，
 * 没有可比较的对象。投影表自身（`workHistoryRepo`）不在本清单口径内，它由 `projectionGuards` 守。
 *
 * 清单的粒度是「哪个文件能用哪个写方法」而不是调用次数——`playbackProgressService` 里
 * `putGuarded` 有两处（`recordProgress` 与 `projectFromHistory` 补建），它们共用同一个白名单条目。
 *
 * BK-02 的 `backupRelinkService` 四条是「把备份里的进度接回本机文件」这一件事的四面：
 * `putGuarded` 写逐版本进度行（沿用 HI-03 的采样时刻闸门，导入的旧位置不许盖掉本机更新的播放，
 * 所以写回**不是**裸 `saveMany`）；`markAvailabilityByRoot` 在写回时把接上文件的行从 `missing` 翻回
 * 可用；撤销那一面拆成两条——`removeMany` 删掉 apply 新建的行，`saveMany` 把 apply 覆盖掉的行
 * 原样放回（决策 U8 的撤销是「回到写回前」，按主键一删了之会把用户自己的进度删掉，
 * 12-10 模拟器实测踩过）。放回的是留痕里那份本机原值，不需要也不该再过采样时刻闸门。
 * 四条都在同一个事务清单里，撤销不会留下半批。
 *
 * BUG-03 批次 B 给 `localScanService` 开两条：同路径重复行归并时，挂在被删 id 上的逐版本进度
 * 必须跟着换主人（本地那族的主键就是 `localFileVersionKeyOf(fileId)`），所以 `saveMany` 写改过键的
 * 行、`removeMany` 清掉旧键。这两处**只是改键**：位置这个事实没变，因此沿用原行的 `rev` 与
 * `updatedAt`，既不涨代次也不过陈旧闸门——写进度的编排点仍然只有 `savePlaybackProgress` 一个，
 * 本清单不因归并而多出一条「可以直接写位置」的入口。删旧行与写新行同事务，失败即整批不落地，
 * 不会留下「文件行已删、进度挂在死 id 上」。
 *
 * C2 的 `dataConsistencyService` 两条与 HI-01/BK-02 同族，是「删除 + 放回」的两面：巡检清理的
 * 是**源还在但条目行已消失且没留快照**的历史行（`removeMany`），撤销就把删除那一刻读到的原行
 * 按主键放回去（`saveMany`）。这里既不套陈旧闸门也不走新者胜：行是刚被本机删掉的，快照就是本机事实，
 * 没有可比较的对象。两条都在各自单表事务里，且修复前必须先过行数上限——超过 `UNDO_MAX_ROWS`
 * 直接中止，所以不存在「删了一批拿不回来」的入口。
 */
const WRITE_SURFACE_BASELINE = [
  'src/services/backupRelinkService.ts :: playbackProgressRepo.markAvailabilityByRoot',
  'src/services/backupRelinkService.ts :: playbackProgressRepo.putGuarded',
  'src/services/backupRelinkService.ts :: playbackProgressRepo.removeMany',
  'src/services/backupRelinkService.ts :: playbackProgressRepo.saveMany',
  'src/services/backupService.ts :: historyRepo.clear',
  'src/services/backupService.ts :: historyRepo.saveMany',
  'src/services/backupService.ts :: historyRepo.saveManyNewestWins',
  'src/services/backupService.ts :: playbackProgressRepo.deleteByOrigin',
  'src/services/backupService.ts :: playbackProgressRepo.saveMany',
  'src/services/backupService.ts :: playbackProgressRepo.saveManyGuarded',
  'src/services/dataConsistencyService.ts :: historyRepo.removeMany',
  'src/services/dataConsistencyService.ts :: historyRepo.saveMany',
  'src/services/historyService.ts :: historyRepo.clear',
  'src/services/historyService.ts :: historyRepo.remove',
  'src/services/historyService.ts :: historyRepo.save',
  'src/services/historyService.ts :: historyRepo.saveGuarded',
  'src/services/localScanService.ts :: playbackProgressRepo.removeMany',
  'src/services/localScanService.ts :: playbackProgressRepo.saveMany',
  'src/services/playbackProgressService.ts :: playbackProgressRepo.markAvailabilityByRoot',
  'src/services/playbackProgressService.ts :: playbackProgressRepo.putGuarded',
  'src/services/settingsService.ts :: historyRepo.clear',
  'src/services/settingsService.ts :: playbackProgressRepo.clear',
  'src/services/workHistoryService.ts :: historyRepo.removeMany',
  'src/services/workHistoryService.ts :: historyRepo.saveMany',
  'src/services/workHistoryService.ts :: playbackProgressRepo.removeMany',
  'src/services/workHistoryService.ts :: playbackProgressRepo.saveMany',
];

function writeSurfaceOf(text: string, rel: string): string[] {
  const hits: string[] = [];
  for (const m of text.matchAll(REPO_CALL)) {
    if (!WRITE_METHODS.has(m[2])) continue;
    hits.push(`${rel} :: ${m[1]}.${m[2]}`);
  }
  return hits;
}

/**
 * 取 `name(...)` 之后配对的函数体（对象方法与普通函数都取，按括号深度而不是行号）。
 *
 * 同名出现多次时只取**有函数体的那一次**：`saveProgressWithOutcome` 在接口声明里也出现一次，
 * 它的下一个 `{` 属于后面的别的代码，按第一次匹配取体会静默量错对象。
 */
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

/** 裸覆盖写的违规行：`xxxRepo.saveMany(` 出现在非 `else` 行（混进合并分支的那条） */
function bareOverwriteLines(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /(?:^|[^a-zA-Z])(historyRepo|playbackProgressRepo)\.saveMany\s*\(/.test(line))
    .filter((line) => !line.startsWith('else'));
}

/** `savePlaybackProgress(` 实参块里出现几个 `takenAt:`（两跳各一个才算穿透） */
function takenAtHops(text: string): number {
  const matched = /\bsavePlaybackProgress\s*\(/.exec(text);
  if (!matched) return -1;
  const open = matched.index + matched[0].length - 1;
  let depth = 0;
  let end = text.length;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')') {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  return (text.slice(open, end).match(/\btakenAt:/g) ?? []).length;
}

describe('进度写入面白名单（HI-03 批次 A/B/C）', () => {
  it('扫到了源码文件（防目录移动后静默空跑）', () => {
    expect(FILES.length).toBeGreaterThan(300);
    expect(FILES).toContain('src/services/playbackProgressService.ts');
  });

  it('两张进度表 + 历史表的写入口与基线逐条等集（只减不增）', () => {
    const hits = new Set<string>();
    for (const rel of FILES) {
      if (REPO_OWN_FILES.has(rel)) continue;
      for (const hit of writeSurfaceOf(sourceOf(rel), rel)) hits.add(hit);
    }
    expect([...hits].sort()).toEqual([...WRITE_SURFACE_BASELINE].sort());
  });

  it('正控制：视图里直接写库会被记进清单', () => {
    const fake = '  await playbackProgressRepo.putGuarded(row, 1);\n  await historyRepo.saveGuarded(row);\n';
    expect(writeSurfaceOf(fake, 'src/views/Fake.vue')).toEqual([
      'src/views/Fake.vue :: playbackProgressRepo.putGuarded',
      'src/views/Fake.vue :: historyRepo.saveGuarded',
    ]);
  });

  it('正控制：读方法不计入写入口（listAll/get 不是冲突面）', () => {
    const fake = '  const rows = await historyRepo.listAll(HISTORY_MAX);\n  const one = await playbackProgressRepo.get(id);\n';
    expect(writeSurfaceOf(fake, 'src/services/Fake.ts')).toEqual([]);
  });
});

describe('备份合并分支的新者胜（HI-03 批次 B，决策 V2）', () => {
  it('备份导入里每一处裸 saveMany 都在 else 行（覆盖模式专用）', () => {
    expect(bareOverwriteLines(sourceOf('src/services/backupService.ts'))).toEqual([]);
  });

  it('正控制：merge 分支直接 saveMany 会被抓出来', () => {
    const fake = [
      "  if (mode === 'merge') await historyRepo.saveMany(history, tx);",
      '  else await playbackProgressRepo.saveMany(rows, tx);',
    ].join('\n');
    expect(bareOverwriteLines(fake)).toEqual(["if (mode === 'merge') await historyRepo.saveMany(history, tx);"]);
  });

  it('两条 merge 分支确实各走各的判定口', () => {
    const code = sourceOf('src/services/backupService.ts');
    expect(code).toContain('historyRepo.saveManyNewestWins(');
    expect(code).toContain('playbackProgressRepo.saveManyGuarded(');
  });
});

describe('整根移除只标不删（HI-03 批次 C，决策 U4/V1）', () => {
  // 注意口径：`purgeRoot` 里 `localWorksRepo.deleteByRoot` 那几条**该照旧删**（作品投影是死账），
  // 只有进度表这一族换成标记。所以守卫扫的是「谁还在删进度」，而不是「有没有出现 deleteByRoot」。
  it('src 里没有任何地方再删版本进度行', () => {
    const deleters: string[] = [];
    for (const rel of FILES) {
      if (REPO_OWN_FILES.has(rel)) continue;
      if (/\bplaybackProgressRepo\s*\.\s*deleteByRoot\s*\(/.test(sourceOf(rel))) deleters.push(rel);
    }
    expect(deleters).toEqual([]);
  });

  it('purgeRoot 体里改成了可用性标记', () => {
    const body = bodyOf(sourceOf('src/services/localScanService.ts'), 'purgeRoot');
    expect(body).toContain("markAvailability(rootId, 'missing'");
  });

  it('正控制：把标记换回删行的写法会被抓到', () => {
    const fake = [
      '  const { localWorksRepo } = await import("@/db/repositories/localWorksRepo");',
      '  await playbackProgressRepo.deleteByRoot(rootId, tx);',
    ].join('\n');
    expect(/\bplaybackProgressRepo\s*\.\s*deleteByRoot\s*\(/.test(fake)).toBe(true);
    // 同一段里的别的表删行不受影响（口径只针对进度表）
    expect(/\blocalWorksRepo\s*\.\s*deleteByRoot\s*\(/.test('  await localWorksRepo.deleteByRoot(rootId, tx);')).toBe(true);
  });

  it('写入路径把可用性翻回 available（同 fileId 回归即自动清标记）', () => {
    expect(sourceOf('src/services/playbackProgressService.ts')).toContain("availability: 'available'");
  });
});

describe('统一编排入口与采样时刻穿透（HI-03 批次 A，决策 U1/V3）', () => {
  it('src 里除编排点自身外没有第二个 recordProgress 调用点', () => {
    const callers = FILES.filter(
      (rel) => rel !== 'src/services/playbackProgressService.ts' && /\brecordProgress\s*\(/.test(sourceOf(rel)),
    );
    expect(callers).toEqual([]);
  });

  it('正控制：控制器绕过编排点直接写版本表会被抓到', () => {
    const text = "await recordProgress({ origin: 'download', taskId: 't', positionSec: 1, durationSec: 2, finished: false });";
    expect(/\brecordProgress\s*\(/.test(text)).toBe(true);
  });

  it('播放上报把采样时刻同时交给两跳', () => {
    expect(takenAtHops(sourceOf('src/composables/usePlayerController.ts'))).toBe(2);
  });

  it('正控制：只给版本跳带 takenAt 时历史那一跳判不了陈旧', () => {
    const fake = [
      'savePlaybackProgress({',
      "  version: { origin: 'web', takenAt: meta.takenAt },",
      "  history: { sourceId: 's' },",
      '});',
    ].join('\n');
    expect(takenAtHops(fake)).toBe(1);
  });

  it('拒写那一支先返回、不发事件（库没变就不该重刷继续观看）', () => {
    const body = bodyOf(sourceOf('src/services/historyService.ts'), 'saveProgressWithOutcome');
    const rejected = body.indexOf("'rejected_stale'");
    const emitted = body.indexOf("emit('history:changed'");
    expect(rejected).toBeGreaterThan(-1);
    expect(emitted).toBeGreaterThan(-1);
    expect(rejected).toBeLessThan(emitted);
  });
});
