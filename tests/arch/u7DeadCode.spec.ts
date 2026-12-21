/**
 * 死代码处置守卫（U7，设计稿对账表「无 UI」列）
 *
 * 这一批删的是「挂载了但没有任何入口能打开」的东西。删干净本身不会红，**复活**才会：
 * 组件文件回来、`player.css` 那三条规则被抄回、store 里再挂一份 `speed` —— 都只在
 * bundle 体积与「两个读数口径」上留痕。所以规则落在源码形态上，与 `layerBoundaries.spec.ts` 同类：
 *
 * 1. **零引用面**：四个死组件/死状态的名字在 `src/**` 里不得再被**引用**。
 *    注释里点名是被允许且刻意保留的——计划要求「注释一并改」，改完的样子就是
 *    「面板 `DownloadPreflightSheet` 已随 U7 删除」这类历史说明（`storageHeadroom.ts:5`）。
 *    所以判据是「出现它的每一行都必须是注释行」：`import` 回来、CSS 选择器抄回来都会红。
 *    `SpeedSheet` 明确**不在**名单内——它有活入口（折叠条倍速药丸 → 就地弹层），删它才是缺陷。
 * 2. **入口仍在（红线 5）**：被删组件原本"看起来负责"的三件事必须仍然有人负责——
 *    跳过片头归 `PlayerControls` 的 `.pl-skip__btn` 胶囊、倍速归控制条就地弹层与
 *    `PlayerView` 的 `SpeedSheet`、下载前空间闸门归 `storageHeadroom` 在 `runCreate` 体内的那一道。
 * 3. **一个读数一个口径**：合计速率只剩 `downloadRateLimiter.stats()` 一个出处，
 *    store 不得再镜像一份 `speed`（那份从没被 UI 读过，是"列表按 `task.speedBps` 显示"的重复记账）。
 *
 * 每条扫描都配正控制：同一套函数必须能在人造文本里抓到违规，防止正则退化成永真断言。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { describe, expect, it } from 'vitest';

// happy-dom 下 import.meta.url 不是 file: 协议，取进程工作目录（vitest 以仓库根启动）。
const ROOT = process.cwd();
const SRC = join(ROOT, 'src');

/** 本批删除的名字：出现在注释以外即红 */
const DEAD_NAMES = [
  'SkipIntroPrompt',
  'DownloadPreflightSheet',
  'DownloadBatchGroup',
  'refreshSpeed',
  'player-stage--portrait',
  'player-scrim--top',
  'player-scrim--bottom',
] as const;

const DEAD_PATHS = [
  'src/components/player/SkipIntroPrompt.vue',
  'src/components/download/DownloadPreflightSheet.vue',
  'src/components/download/DownloadBatchGroup.vue',
] as const;

function srcFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) srcFiles(full, out);
    else if (/\.(ts|vue|css)$/.test(entry)) out.push(relative(ROOT, full).split(sep).join('/'));
  }
  return out.sort();
}

const files = srcFiles(SRC);
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');
const texts = files.map((rel) => ({ rel, text: read(rel) }));

/** 注释行以外的内容才算引用 */
function codeLines(text: string): string[] {
  let inBlock = false;
  return text.split(/\r?\n/).flatMap((line) => {
    const trimmed = line.trim();
    if (inBlock) {
      if (trimmed.includes('*/')) inBlock = false;
      return [];
    }
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) inBlock = true;
      return [];
    }
    if (trimmed.startsWith('//') || trimmed.startsWith('*')) return [];
    const cut = line.indexOf('//');
    return [cut === -1 ? line : line.slice(0, cut)];
  });
}

/**
 * 从 `pattern` 命中的位置起，按花括号配平取出整个函数体（含签名行）。
 * 起始括号只认「行尾那个 `{`」：返回类型里的 `Promise<{ a: T }>` 也带 `{`，
 * 直接 indexOf 会把函数体截断在签名行上。
 */
function fnBody(text: string, pattern: RegExp): string {
  const m = pattern.exec(text);
  if (!m) return '';
  let open = -1;
  for (let i = text.indexOf('{', m.index); i !== -1 && open === -1; i = text.indexOf('{', i + 1)) {
    const eol = text.indexOf('\n', i);
    if (/^\s*$/.test(text.slice(i + 1, eol === -1 ? text.length : eol))) open = i;
  }
  if (open === -1) return '';
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(m.index, i + 1);
    }
  }
  return '';
}

describe('U7 零引用面', () => {
  it('扫到了源码文件（防目录移动后静默空跑）', () => {
    expect(files.length).toBeGreaterThan(300);
    expect(files).toContain('src/styles/player.css');
  });

  it('四个死组件与其派生状态在 src 里只剩注释级提及', () => {
    const hits: string[] = [];
    for (const { rel, text } of texts) {
      for (const name of DEAD_NAMES) {
        const live = codeLines(text).filter((line) => line.includes(name));
        if (live.length) hits.push(`${rel} -> ${name}: ${live[0].trim()}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it('组件文件没有悄悄回来', () => {
    DEAD_PATHS.forEach((rel) =>
      expect(existsSync(join(ROOT, rel)), `${rel} 又出现了`).toBe(false),
    );
  });

  it('SpeedSheet 仍在（它有活入口，本批刻意不删）', () => {
    expect(existsSync(join(ROOT, 'src', 'components', 'player', 'SpeedSheet.vue'))).toBe(true);
  });

  it('正控制：复活成 import / CSS 选择器 / 非注释行都会被抓到', () => {
    const vue = [
      '<script setup lang="ts">',
      'import SkipIntroPrompt from "@/components/player/SkipIntroPrompt.vue";',
      'const refreshSpeed = () => {}; // 只有注释里提到 refreshSpeed 的行不算引用',
      'const note = 1; // refreshSpeed',
      '</script>',
    ].join('\n');
    const css = '.player-stage--portrait { aspect-ratio: 16 / 9; }';
    const noted = ' * 面板 `DownloadPreflightSheet` 已随 U7 删除';
    expect(codeLines(vue).filter((l) => l.includes('SkipIntroPrompt'))).toHaveLength(1);
    expect(codeLines(vue).filter((l) => l.includes('refreshSpeed'))).toHaveLength(1);
    expect(codeLines(css).filter((l) => l.includes('player-stage--portrait'))).toHaveLength(1);
    expect(codeLines(noted).filter((l) => l.includes('DownloadPreflightSheet'))).toHaveLength(0);
  });
});

describe('U7 入口仍在（红线 5）', () => {
  const controls = read('src/components/player/PlayerControls.vue');
  const view = read('src/views/PlayerView.vue');
  const headroom = read('src/services/storageHeadroom.ts');
  const service = read('src/services/downloadService.ts');

  it('跳过片头仍由控制条胶囊负责', () => {
    expect(controls).toContain('pl-skip__btn');
    expect(controls).toMatch(/emit\("skip"\)|emit\('skip'\)/);
    // B1 第六批：胶囊的动作从 `useSkipMarkPanel` 摊平出来，接线改挂 `skipNow`
    expect(view).toMatch(/@skip="skipNow"/);
    expect(view).toMatch(/useSkipMarkPanel/);
    expect(read('src/composables/useSkipMarkPanel.ts')).toMatch(/useSkipIntro/);
  });

  it('倍速仍是控制条就地弹层 + SpeedSheet 两个活入口', () => {
    expect(controls).toMatch(/togglePop\('rate'\)/);
    expect(controls).toMatch(/emit\("set-rate"|emit\('set-rate'/);
    expect(view).toMatch(/@click="speedOpen = true"/);
    expect(view).toMatch(/<SpeedSheet v-model="speedOpen"/);
  });

  it('下载空间闸门仍挂在唯一新建入口 runCreate 体内', () => {
    expect(headroom).toMatch(/export async function assertEnqueueHeadroom/);
    expect(headroom).toMatch(/E_STORAGE_QUOTA/);
    const body = fnBody(service, /async function runCreate\(/);
    expect(body, 'runCreate 本体没取到').toBeTruthy();
    expect(body).toContain('await assertEnqueueHeadroom()');
    expect(service).toMatch(/const settled = runCreate\(/);
  });

  it('合计速率只剩一个出处，store 不再镜像一份', () => {
    const store = read('src/stores/downloadStore.ts');
    expect(codeLines(store).some((l) => /\bspeed\b/.test(l))).toBe(false);
    expect(service).toMatch(/return downloadRateLimiter\.stats\(\)/);
    // 列表读数口径仍是每条任务自己的 speedBps
    expect(read('src/components/download/DownloadItem.vue')).toContain('task.speedBps');
  });

  it('正控制：store 里再挂一份 speed 会被抓到', () => {
    const fake = 'const speed = ref({ totalBps: 0 }); // 注释里的 speed 不算';
    expect(codeLines(fake).some((l) => /\bspeed\b/.test(l))).toBe(true);
  });
});
