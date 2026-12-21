/**
 * MX-01 能力判定守卫（批次 B）
 *
 * 两条规则，都对应实测过的存量事实，不是预防性的：
 *
 * 1. **`isNative()` 不许再涨**。批次前全仓 98 处（44 文件）「是不是原生」的判定，绝大多数
 *    把它当成了「有没有某能力」——旧 APK 缺桥时它仍为真，浏览器里 `Notification` /
 *    `navigator.storage.estimate()` / File System Access 又确实存在。
 *    一次迁完批次前那 33 个管辖文件不现实（会打穿并行会话），所以走仓内既有口径：
 *    **基线只减不增**，涨一条即红，少一条也红（逼着把清单同步缩回去）。
 *    桥层 27 处不在管辖范围：`src/native/**` 按端选通道是正当用法；`src/shared/platform.ts`
 *    是定义处本身。`src/services/capabilityService.ts` 的读数 = 注册表自己的探针分支，
 *    它是「isNative 只许出现在这里」那条规矩在守卫里的锚点。
 * 2. **能力名与探针集不许漂移**：`CapabilityName` 联合里的每一项都必须在
 *    `CAPABILITY_NAMES` 里有对应名字，探针集是全量映射（类型检查已保证，这里再钉一次运行时口径）。
 *
 * 每条规则都配**正控制**（同一段代码里必须能抓到人造违规），防止正则退化成永真断言。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { describe, expect, it } from 'vitest';

import { CAPABILITY_NAMES } from '@/services/capabilityService';
import type { CapabilityName } from '@/types';

// happy-dom 下 import.meta.url 不是 file: 协议，取进程工作目录（vitest 以仓库根启动）。
const ROOT = process.cwd();
const SRC = join(ROOT, 'src');

/**
 * 表现层/服务层/源适配层的 `isNative(` 存量基线（合并树实测：32 文件 / 68 处）。
 * MX-01 批次 B/C 迁掉 4 个文件 8 处（`castService` 3 / `SourceCard` 1 / `backupScheduler` 1
 * 清零，`downloadService` 18→15），注册表自己占 5 处探针分支。迁移一批就删一行；
 * 想加一行，先想清楚它是不是该写成能力判定。
 */
const IS_NATIVE_BASELINE: Record<string, number> = {
  'src/App.vue': 1,
  'src/components/common/SafeModeBanner.vue': 1,
  'src/components/health/QuarantinePanel.vue': 1,
  'src/composables/useBackButton.ts': 1,
  'src/composables/useHaptic.ts': 1,
  'src/player/FullscreenController.ts': 1,
  'src/player/OrientationController.ts': 2,
  'src/services/backupService.ts': 4,
  // 注册表自己的探针分支：按端选「问桥」还是「问浏览器」，是合法用法
  'src/services/capabilityService.ts': 5,
  'src/services/deviceService.ts': 6,
  'src/services/downloadPreflight.ts': 1,
  'src/services/downloadService.ts': 15,
  'src/services/hlsDownloader.ts': 4,
  'src/services/jarProbe.ts': 1,
  'src/services/localRootService.ts': 2,
  'src/services/offlineRemuxMigration.ts': 1,
  // PL-03 随批登记：`hostPlatform()` 是档位标识（正当），`nativeAvailable` 读的是平台判定
  // 而不是 `nativePlayback` 能力——判定是同步路径、探针是异步，收口要另开一轮决策（MX-03 接续）
  'src/services/playbackLocatorService.ts': 2,
  'src/services/playTraceService.ts': 1,
  'src/services/prewarmState.ts': 1,
  'src/services/replayService.ts': 1,
  'src/services/sourceBlockState.ts': 1,
  'src/services/subscriptionLifecycleService.ts': 1,
  'src/services/urlLivenessProbe.ts': 1,
  'src/shared/logBus.ts': 1,
  // C4 随批登记：应用壳注册的第一道闸门就是「是不是原生容器」——APK 与 Web 共用同一份产物，
  // 原生侧必须早于任何浏览器 API 探测退出，这条用法正是本模块存在的理由
  'src/shared/pwaShell.ts': 1,
  'src/sources/site/SiteAdapter.ts': 1,
  'src/sources/site/playPageResolver.ts': 1,
  'src/sources/spider/SpiderAdapter.ts': 4,
  'src/views/BackupView.vue': 1,
  'src/views/LogsView.vue': 2,
  'src/views/SkipMarksView.vue': 1,
  'src/views/WatchReportView.vue': 1,
  'src/views/WelcomeView.vue': 1,
};

/** 桥层与定义处：按端选通道是它们的本职工作，不计入基线 */
function isOutScope(rel: string): boolean {
  return rel.startsWith('src/native/') || rel === 'src/shared/platform.ts';
}

function srcFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) srcFiles(full, out);
    else if (/\.(ts|vue)$/.test(entry)) out.push(relative(ROOT, full).split(sep).join('/'));
  }
  return out.sort();
}

/**
 * 按文本出现次数计数（注释与字符串一并计入），刻意的粗口径。
 *
 * 曾想过先剥注释再数（把「提到这个词」和「真的这么写」分开），但那个扫描器很容易在
 * 正则字面量里的引号上走偏——`/["']/` 会把后面几百行吞成一个"字符串"，于是 4 处真调用
 * 静默归零，基线跟着缩，守卫变成摆设。**漏计比多计危险得多**，所以宁可粗。
 * 代价写成约定：迁走一处，就别在注释里留下 `isNative(`，读数才会跟着掉。
 */
function isNativeCalls(rel: string): number {
  return (readFileSync(join(ROOT, rel), 'utf8').match(/isNative\(/g) ?? []).length;
}

const files = srcFiles(SRC);

describe('MX-01 能力判定守卫', () => {
  it('扫到了源码文件（防目录移动后静默空跑）', () => {
    expect(files.length).toBeGreaterThan(300);
    expect(files).toContain('src/services/capabilityService.ts');
  });

  it('isNative( 的存量与基线逐文件一致（只减不增）', () => {
    const actual: Record<string, number> = {};
    for (const rel of files) {
      if (isOutScope(rel)) continue;
      const count = isNativeCalls(rel);
      if (count > 0) actual[rel] = count;
    }
    const grown = Object.entries(actual).filter(([rel, n]) => n > (IS_NATIVE_BASELINE[rel] ?? 0));
    const shrunk = Object.entries(actual).filter(([rel, n]) => n < (IS_NATIVE_BASELINE[rel] ?? 0));
    const removed = Object.keys(IS_NATIVE_BASELINE).filter((rel) => !(rel in actual));
    expect(
      { grown, shrunk, removed },
      `基线漂移：新增/变多 ${JSON.stringify(grown)}；变少 ${JSON.stringify(shrunk)}；清零 ${JSON.stringify(removed)}。` +
        '变少或清零是好事——把 IS_NATIVE_BASELINE 同步改掉即可。',
    ).toEqual({ grown: [], shrunk: [], removed: [] });
  });

  it('正控制：人造的新增 isNative 分支确实会被抓到', () => {
    const rel = 'src/views/__fake__.vue';
    const code = "<script setup lang=\"ts\">\nimport { isNative } from '@/shared/platform';\nif (isNative()) doThing();\n</script>";
    const count = (code.match(/isNative\(/g) ?? []).length;
    expect(count).toBe(1);
    expect(count > (IS_NATIVE_BASELINE[rel] ?? 0)).toBe(true);
    // 桥层不受这条管：按端选通道是桥的本职
    expect(isOutScope('src/native/localFs.ts')).toBe(true);
    expect(isOutScope(rel)).toBe(false);
  });

  it('能力名与登记表一一对应（加名字忘了加探针就红）', () => {
    const names = CAPABILITY_NAMES as readonly string[];
    expect(new Set(names).size).toBe(names.length);
    // 联合类型的每一项都在表内：靠 `satisfies readonly CapabilityName[]` 保证不写错，
    // 这里再验「没漏项」——漏项是运行时看不出来的那种错（UI 读到 undefined 会被当成不支持）。
    const expected: CapabilityName[] = [
      'selectDirectory',
      'persistPermission',
      'fileSystemAccess',
      'scanInBackground',
      'nativePlayback',
      'shareFile',
      'notifications',
      'quota',
      'spiderRuntime',
    ];
    expect([...names].sort()).toEqual([...expected].sort());
  });

  it('正控制：漏登记一项就会被抓到', () => {
    const partial = CAPABILITY_NAMES.slice(0, -1);
    expect(partial.length).toBeLessThan(CAPABILITY_NAMES.length);
  });
});
