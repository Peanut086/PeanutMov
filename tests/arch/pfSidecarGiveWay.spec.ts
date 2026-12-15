/**
 * 弹幕旁听席的结构守卫（P-F，设计稿 note 05）
 *
 * P-F 最容易被改坏的三件事都「看不出来」：让位改成给画面写宽度、右列吃了一份自己算的弹幕、
 * 出画时画面内的互动闸门没跟着收——三种都还能渲染，只在真机上以「画幅不对 / 两份读数对不上 /
 * 点了没反应」暴露。所以规则落在源码形态上，与 `foldParamBand.spec.ts` 同类。
 *
 * 1. **让位是纯 CSS 几何**：`--z-sidecar` 必须夹在 `--z-hud` 与 `--z-chrome` 之间（红线 2：
 *    既有层不许为了压过 chrome 而抬），出画态给 `.pl-stage` 加 `padding-right`，
 *    且整段落在横屏容器查询里；`NativeEngine` / `PlayerController` 一个字都不碰（红线 9：
 *    Surface 靠 `watchRect` 已有的 ResizeObserver 跟随，改监听就等于绕过那条验证）。
 * 2. **一份弹幕两个读者**：`danmakuComments` 只在 `overlay.load()` 那一行旁边镜像写入，
 *    清场只走 `clearDanmakuRendered`——否则「画面里飘的」和「右列念的」会分叉。
 * 3. **出画即收互动**：`danmakuInteractive` 必须含 `!danmakuSidecarOpen`，不然操作条会指向
 *    已经搬走的文字；**无数据＝无入口**（红线 10）：挂载与入口都受长度闸门管。
 * 4. **只读**：旁听席没有输入口，也不 import 任何回写源站的能力。
 *
 * 每条扫描都配正控制：同一套函数必须能在人造文本里抓到违规，防止正则退化成永真断言。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

// happy-dom 下 import.meta.url 不是 file: 协议，取进程工作目录（vitest 以仓库根启动）。
const ROOT = process.cwd();
const read = (...parts: string[]): string => readFileSync(join(ROOT, ...parts), 'utf8');

const css = read('src', 'styles', 'player-chrome.css');
const panel = read('src', 'composables', 'useDanmakuPanel.ts');
const view = read('src', 'views', 'PlayerView.vue');
const sidecar = read('src', 'components', 'player', 'DanmakuSidecar.vue');
const engineFiles = [
  { name: 'NativeEngine', text: read('src', 'player', 'NativeEngine.ts') },
  { name: 'PlayerController', text: read('src', 'player', 'PlayerController.ts') },
];

/** 画面岛内自低向高的层序；旁听席排在 HUD 与控制条之间（P-F 新插的一档） */
const LADDER = [
  '--z-canvas',
  '--z-danmaku',
  '--z-sub',
  '--z-mini',
  '--z-hud',
  '--z-sidecar',
  '--z-chrome',
  '--z-lock',
  '--z-drawer',
];

/** composable 内的函数体（本仓库这些函数都在缩进 2 空格内，闭合括号独占一行） */
function fnBody(text: string, name: string): string {
  const at = text.indexOf(`function ${name}(`);
  if (at < 0) return '';
  const open = text.indexOf('{', at);
  const close = text.indexOf('\n  }', open);
  return close < 0 ? '' : text.slice(open + 1, close);
}

/** 从 `at` 往回找它所属的顶层块（顶层闭合括号在第 0 列），用于判定「规则在容器查询里」 */
function enclosingTopLevelBlock(text: string, at: number): string {
  const start = text.lastIndexOf('@container', at);
  if (start < 0) return '';
  const end = text.indexOf('\n}', start);
  return end < 0 ? '' : text.slice(start, end);
}

/** 取令牌声明的数值（没有声明返回 null） */
function tokenValue(text: string, name: string): number | null {
  const hit = new RegExp(`${name}:\\s*(\\d+)`).exec(text);
  return hit === null ? null : Number(hit[1]);
}

/** 取 `const NAME = computed(...)` 的整个实参段（按括号配对走，不依赖换行排版） */
function computedBody(text: string, name: string): string {
  const at = text.indexOf(`const ${name} = computed(`);
  if (at < 0) return '';
  const open = at + `const ${name} = computed`.length;
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const c = text[i];
    if (c === '(') depth += 1;
    else if (c === ')') {
      depth -= 1;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  return text.slice(open);
}

describe('P-F 让位几何', () => {
  it('层序令牌齐全、旁听席夹在 HUD 与控制条之间，既有档位数值没被挪动', () => {
    const declared = LADDER.map((token) => [token, tokenValue(css, token)] as const);
    declared.forEach(([token, value]) =>
      expect(value, `令牌 ${token} 未命中`).not.toBeNull(),
    );
    // 数值严格递增＝没有谁为了压过别人偷偷抬档（红线 2）
    for (let i = 1; i < declared.length; i += 1) {
      expect(declared[i]![1] as number, `层级顺序被打乱：${declared[i]![0]}`).toBeGreaterThan(
        declared[i - 1]![1] as number,
      );
    }
  });

  it('出画给 .pl-stage 加 padding-right，而不是改画面宽度', () => {
    const at = css.search(/\.pl-shell\[data-sidecar="1"\] \.pl-stage/);
    expect(at, '出画让位规则未命中').toBeGreaterThan(-1);
    const body = css.slice(at, css.indexOf('}', at));
    expect(body).toMatch(/padding-right:\s*var\(--sidecar-w\)/);
    expect(body).not.toMatch(/\bwidth\b/);
  });

  it('列宽与让位量读同一枚变量，两处不各算各的', () => {
    const at = css.indexOf('width: var(--sidecar-w)');
    expect(at, '右列宽度没吃 --sidecar-w').toBeGreaterThan(-1);
    expect(enclosingTopLevelBlock(css, at)).toContain('.pl-side {');
    expect(css).toMatch(/--sidecar-w:\s*clamp\(/);
  });

  it('整段旁听席规则在横屏容器查询内（竖屏让位＝没画面）', () => {
    const at = css.search(/\.pl-shell\[data-sidecar="1"\] \.pl-stage/);
    const block = enclosingTopLevelBlock(css, at);
    expect(block, '让位规则不在任何容器查询块里').toContain(
      '@container player (min-aspect-ratio: 1/1)',
    );
    // PiP 里右列整块不存在：窄列在画中画窗口里没有落点
    expect(css).toMatch(/\.player-root--pip \.pl-side \{\s*\n\s*display: none;/);
  });

  it('控制条不二次让位（真机读数：chrome 已在 .pl-picture 内随画幅收到 75%）', () => {
    // `.pl-chrome → .player-surface → .pl-picture` 都在被 padding 收窄的子树里，
    // 再给顶栏/底栏加一次 right 会在 600 的坐标系里二次扣到 420，画面上凭空少一条控制带。
    const secondGiveWay =
      /\.pl-shell\[data-sidecar="1"\][^{]*\.(?:pl-top|pl-bottom|pl-mini)[^{]*\{[^}]*\bright:\s*var\(--sidecar-w\)/;
    expect(css, '顶栏/底栏/微进度被二次让位').not.toMatch(secondGiveWay);
    const fake = `${css}\n.pl-shell[data-sidecar="1"] .pl-top {\n  right: var(--sidecar-w);\n}\n`;
    expect(fake, '正控制失效：补回二次让位也抓不到').toMatch(secondGiveWay);
  });

  it('引擎侧一个字没改：出画靠既有的 watchRect 跟随', () => {
    engineFiles.forEach(({ name, text }) =>
      expect(text, `${name} 里出现了 sidecar`).not.toMatch(/sidecar/i),
    );
  });

  it('正控制：宽度让位 / 越层抬档 / 引擎伸手三种写法都判红', () => {
    const fakeCss = [
      '',
      '.pl-shell[data-sidecar="1"] .pl-picture {',
      '  width: 75%;',
      '}',
    ].join('\n');
    const at = fakeCss.search(/\.pl-shell\[data-sidecar="1"\] \.pl-picture/);
    expect(fakeCss.slice(at, fakeCss.indexOf('}', at))).toMatch(/\bwidth\b/);
    expect(enclosingTopLevelBlock(fakeCss, at)).toBe('');

    const ladder = ['--z-hud: 5;', '--z-chrome: 10;', '--z-sidecar: 12;'].join('\n');
    expect((tokenValue(ladder, '--z-sidecar') as number) > (tokenValue(ladder, '--z-chrome') as number)).toBe(
      true,
    );
    expect('this.watchRect = input.sidecar ? 1 : 0').toMatch(/sidecar/i);
  });
});

describe('P-F 一份弹幕两个读者', () => {
  it('唯一的 overlay.load 旁边就是镜像写入', () => {
    const loads = [...panel.matchAll(/overlay\.load\(/g)];
    expect(loads, '渲染层出现第二个 load 点').toHaveLength(1);
    const at = panel.indexOf(loads[0]![0]);
    expect(panel.slice(at, at + 140)).toMatch(/danmakuComments\.value = rendered/);
  });

  it('清场只走 clearDanmakuRendered，画面与右列一起归零', () => {
    const helper = fnBody(panel, 'clearDanmakuRendered');
    expect(helper, 'helper 未命中').not.toBe('');
    expect(helper).toMatch(/overlay\?\.clear\(\)/);
    expect(helper).toMatch(/danmakuComments\.value = \[\]/);

    // 除 Set 之外，任何 overlay 的 clear 都必须落在那个 helper 里（helper 的参数名就是 overlay）
    const receivers = [...panel.matchAll(/([A-Za-z_$][\w$]*)(\?)?\.clear\(\)/g)]
      .map((m) => m[1] as string)
      .filter((receiver) => receiver !== 'danmakuInFlight');
    expect(receivers, '出现绕过 helper 的清场').toEqual(['overlay']);
  });

  it('出画时收掉画面内互动，且闸门仍以总开关为前提', () => {
    const gate = computedBody(panel, 'danmakuInteractive');
    expect(gate, '互动闸门未命中').not.toBe('');
    expect(gate).toContain('danmakuSettings.value.enabled');
    expect(gate).toContain('danmakuSettings.value.interactive');
    expect(gate).toContain('!danmakuSidecarOpen.value');
  });

  it('正控制：漏掉镜像写入、漏掉归零、漏掉闸门都判红', () => {
    const fake = [
      '  overlay.load(rendered);',
      '  return { kind: "shown", count: base.length };',
      'function clearDanmakuRendered(overlay: DanmakuOverlay | null): void {',
      '  overlay?.clear();',
      '}',
      '  const danmakuInteractive = computed(() => danmakuSettings.value.interactive);',
    ].join('\n');
    expect(fake.slice(0, 140)).not.toMatch(/danmakuComments\.value = rendered/);
    expect(fnBody(fake, 'clearDanmakuRendered')).not.toMatch(/danmakuComments\.value = \[\]/);
    expect(computedBody(fake, 'danmakuInteractive')).not.toContain('!danmakuSidecarOpen.value');
    expect(computedBody(fake, 'danmakuInteractive')).toContain('danmakuSettings.value.interactive');
  });
});

describe('P-F 入口与只读', () => {
  it('右列挂载受「有货」闸门，出画态挂在壳上', () => {
    const tag = /<DanmakuSidecar\b([\s\S]*?)\/>/.exec(view)?.[1];
    expect(tag, '旁听席挂载未命中').toBeTruthy();
    expect(tag).toContain('v-if="danmakuComments.length > 0"');
    expect(view).toMatch(/:data-sidecar="danmakuSidecarOpen \? '1' : '0'"/);
  });

  it('入口条件三条齐全：横屏、非画中画、有货', () => {
    const avail = computedBody(view, 'danmakuSidecarAvailable');
    expect(avail, '入口条件未命中').not.toBe('');
    expect(avail).toContain('immersive.value');
    expect(avail).toContain('!pipActive.value');
    expect(avail).toContain('danmakuComments.value.length > 0');
  });

  it('让位条件一消失就收口（退出横屏 / 进画中画 / 开抽屉），反向同理', () => {
    const close = /watch\(\[immersive, pipActive, drawerOpen\][\s\S]*?\n\}\);/.exec(view)?.[0];
    expect(close, '自动收口 watcher 未命中').toBeTruthy();
    expect(close).toMatch(/danmakuSidecarOpen\.value = false/);
    expect(view).toMatch(/watch\(danmakuSidecarOpen, \(open\) => \{\s*\n\s*if \(open\) drawerOpen\.value = false;/);
  });

  it('旁听席只读：没有输入口，也不 import 任何写回能力', () => {
    expect(sidecar).not.toMatch(/<input\b|<textarea\b|contenteditable/);
    expect(sidecar).not.toMatch(/danmakuService|danmakuApi|fetch\(/);
    // 数据与点赞表都从 props 进来，组件自己不取第二份
    expect(sidecar).toMatch(/const props = defineProps<\{/);
  });

  it('正控制：输入框、第二份取数、缺长度闸门的挂载都判红', () => {
    const fakeSidecar =
      '<template><input v-model="draft" /><button @click="fetch(url)">发</button></template>';
    expect(fakeSidecar).toMatch(/<input\b/);
    expect(fakeSidecar).toMatch(/fetch\(/);
    expect(fakeSidecar).toMatch(/danmakuService|danmakuApi|fetch\(/);
    const fakeTag = '<DanmakuSidecar :comments="x" />';
    expect(/v-if="danmakuComments\.length > 0"/.test(fakeTag)).toBe(false);
  });

  it('正控制：入口条件缺任一条都判红', () => {
    const fake = 'const danmakuSidecarAvailable = computed(() => danmakuComments.value.length > 0);';
    const body = computedBody(fake, 'danmakuSidecarAvailable');
    expect(body, '正控制自身失效').not.toBe('');
    expect(body).not.toContain('immersive.value');
    expect(body).not.toContain('!pipActive.value');
  });
});
