/**
 * 播放抽屉行项的同源守卫（P-G 红线 1）
 *
 * P-G 把「更多 / 音画」两页从「分隔线行」改成胶囊行，并给每一行补上行上说明与能力徽标。
 * 稿子要求的是**读法改版、能力集合不动**——一行都不许多，也不许少；已有的显隐条件、
 * 禁用条件、点击动作、测试钩子都得原样留着。这类「只动皮」的批次最怕的就是顺手改判据，
 * 所以把对账钉在源码形态上：
 *
 * 1. **行计数**：更多 14 行、音画 6 行，`sheet-list__label` 一行的主人只有一个；
 * 2. **条件表达式一个字不动**：5 处既有 `v-if` 与 4 处 `:disabled` 逐字保留，
 *    `ToggleSwitch` 的原生引擎闸门（`:disabled="!engineIsNative"`）仍是两颗；
 * 3. **入口钩子保留**：`open-more-sheet` / `open-audio-tracks` / `open-subtitle-tracks`；
 * 4. **倍速与锁屏不进抽屉**：P-C 把倍速放回底栏与竖屏参数带就地弹层，锁屏是壳层状态，
 *    两者都不许在抽屉里再开第二个入口（红线 3）；
 * 5. **徽标不编造状态**（红线 10）：投屏只在 `castSupported === false` 时给徽标，
 *    探测中（`null`）整颗徽标不出现；亮档徽标只属于「此刻真被闸门挡住」的那几行；
 * 6. **行上文案里的数字都从主人推导**：睡眠档位与片头微调步长在说明句里写成了具体值，
 *    主人（`SLEEP_TIMER_MINUTES`、`SkipMarkSheet` 的 `NUDGES`）一改，这条断言就得先红——
 *    不然就是一句会慢慢变成假话的说明。手势阈值那个数在 P-H 里已经退出抽屉文案，
 *    改由帮助卡与引导层绑定常量，对账见 `gestureHelpParity.spec.ts`。
 *
 * 每条扫描都配正控制，防止锚点字符串失配时把「抓不到」当成「通过」。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { SLEEP_TIMER_MINUTES } from '@/composables/useSleepTimer';

// happy-dom 下 import.meta.url 不是 file: 协议，取进程工作目录（vitest 以仓库根启动）。
const ROOT = process.cwd();
const read = (...parts: string[]) => readFileSync(join(ROOT, ...parts), 'utf8');

/** 注释里写满了「倍速」「锁屏」这类散文，扫描前摘掉，免得假绿 */
function stripComments(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

const view = stripComments(read('src', 'views', 'PlayerView.vue'));
const drawerCss = view.slice(view.indexOf('<style scoped'), view.indexOf('</style>'));

/** 抽屉里某一页签的本体：从它的 `<template #x>` 到闭合标签 */
function pane(name: 'ep' | 'line' | 'more' | 'av'): string {
  const start = view.indexOf(`<template #${name}>`);
  const end = view.indexOf('</template>', start);
  return start < 0 || end < 0 ? '' : view.slice(start, end);
}

function countOf(haystack: string, needle: string): number {
  let index = 0;
  let total = 0;
  for (;;) {
    const found = haystack.indexOf(needle, index);
    if (found < 0) return total;
    total += 1;
    index = found + needle.length;
  }
}

const MORE_ROWS = [
  '查看详情',
  '生成观影口令',
  '一帧明信片',
  '下载本集',
  '文件自检',
  '播放诊断包',
  '片头 / 片尾标记',
  '睡眠定时',
  '后台播放',
  '纯音频',
  '收藏',
  '投屏',
  '画中画',
  '手势说明',
];

const AV_ROWS = ['画质', '画面比例', '字幕', '音轨', '弹幕设置', '弹幕样式'];

describe('行计数与行名原样（稿「只动读法」）', () => {
  it('更多 14 行、音画 6 行，说明与行名一一对应', () => {
    const more = pane('more');
    const av = pane('av');
    expect(more).not.toBe('');
    expect(av).not.toBe('');
    expect(countOf(more, 'sheet-list__label')).toBe(14);
    expect(countOf(av, 'sheet-list__label')).toBe(6);
    // 行内说明只有一个类名；多出来的那一处是自检结论（挂在胶囊下方）
    expect(countOf(more, 'sheet-list__note')).toBe(15);
    expect(countOf(av, 'sheet-list__note')).toBe(6);
    expect(countOf(more, 'sheet-list__desc')).toBe(0);
  });

  it('行名逐字对账：14 + 6 个名字都在，且没有第十五种说法', () => {
    const more = pane('more');
    const av = pane('av');
    for (const name of MORE_ROWS) expect(more).toContain(name);
    for (const name of AV_ROWS) expect(av).toContain(name);
    // 正控制：抽屉里没有「清晰度」第二入口，也没有「换源」这类串页的动作名
    expect(more).not.toContain('清晰度');
    expect(av).not.toContain('换一条线路');
  });
});

describe('显隐与禁用条件一个字不动（红线 1）', () => {
  it('五处既有条件仍在原来的页签上', () => {
    expect(pane('more')).toContain('v-if="canScanLocalFile"');
    expect(pane('more')).toContain('v-if="pipSupported"');
    expect(pane('av')).toContain('v-if="engineIsNative"');
    expect(pane('av')).toContain('v-if="danmakuSettings.enabled"');
    expect(pane('ep')).toContain('v-if="epTotal > 1"');
    expect(countOf(pane('more'), 'v-if=')).toBe(4);
    expect(countOf(pane('av'), 'v-if=')).toBe(2);
  });

  it('四处禁用闸门 + 两颗开关的原生引擎约束，仍在原行上', () => {
    const more = pane('more');
    for (const gate of [
      ':disabled="localScan?.running"',
      ':disabled="playTraceExporting"',
      ':disabled="castSupported === false"',
      ':disabled="favoritePending"',
    ]) {
      expect(more).toContain(gate);
    }
    expect(countOf(more, ':disabled="!engineIsNative"')).toBe(2);
    expect(countOf(more, '<ToggleSwitch')).toBe(2);
  });

  it('自检结论的显隐条件原样（结论没跑出来就不占一行）', () => {
    expect(pane('more')).toContain('v-if="localScan && !localScan.running"');
  });
});

describe('入口钩子保留（既有测试与验收脚本的落点）', () => {
  it('顶栏「更多」按钮与音轨/字幕两颗行内钩子都还在', () => {
    expect(view).toContain('data-test="open-more-sheet"');
    expect(pane('av')).toContain('data-test="open-audio-tracks"');
    expect(pane('av')).toContain("'open-subtitle-tracks'");
    // 正控制：音轨行仍然只在原生引擎下出现，钩子不许挪到别处凑数
    expect(pane('more')).not.toContain('open-audio-tracks');
  });
});

describe('倍速与锁屏都不在抽屉里（P-C 的入口归一 + 红线 3）', () => {
  it('四页签都没有倍速行、没有锁屏控件，也不引用那两处状态', () => {
    const drawer = pane('ep') + pane('line') + pane('more') + pane('av');
    expect(drawer).not.toContain('speedOpen');
    expect(drawer).not.toContain('screenLocked');
    // 「倍速不在这里」是页签说明句，行名才算入口：只钉 `>` 与 `<` 之间的裸词
    expect(drawer).not.toMatch(/>\s*倍速\s*(?:<|{{)/);
    expect(drawer).not.toMatch(/>\s*锁屏\s*(?:<|{{)/);
    expect(countOf(pane('more'), '<ToggleSwitch')).toBe(2);
  });

  it('正控制：倍速入口确实在底栏与竖屏参数带，不在抽屉（改动没有把它删掉）', () => {
    expect(view).toContain('data-test="fold-pill-rate"');
    expect(view).toContain('@click="speedOpen = true"');
  });
});

describe('闸门徽标只说真话（红线 10 + 触屏没有 title）', () => {
  it('投屏只在明确不支持时给徽标：探测中（null）整颗不出现', () => {
    const more = pane('more');
    expect(more).toContain('v-if="castSupported === false"');
    expect(more).not.toContain('castSupported === null');
    expect(more).not.toContain('castSupported === true');
  });

  it('亮档只给「此刻被闸门挡住」的四处，前提说明走灰档', () => {
    const more = pane('more');
    const av = pane('av');
    // 亮档静态：投屏；亮档随状态切换：明信片 / 后台播放 / 纯音频
    expect(countOf(more, 'class="sheet-list__gate"')).toBe(4);
    expect(countOf(more, "'sheet-list__gate--note':")).toBe(3);
    // 灰档静态（前提此刻满足，只做归属说明）：自检 / 画中画 / 音轨 / 弹幕样式
    expect(countOf(more, 'class="sheet-list__gate sheet-list__gate--note"')).toBe(2);
    expect(countOf(av, 'class="sheet-list__gate sheet-list__gate--note"')).toBe(2);
  });

  it('手势说明既不写死条数也不写死秒数：清单与阈值都由浮层那一份主人 owns', () => {
    expect(pane('more')).toMatch(/手势与键盘档/);
    expect(pane('more')).not.toMatch(/共\s*\d+\s*[条项]/);
    expect(pane('more')).not.toMatch(/长按\s*\d+\s*秒/);
  });
});

describe('版式改动只落在岛内 token（恒定暗色，不随浅色皮肤翻转）', () => {
  it('胶囊行与徽标的底色取叠色档，不取主题背景长名', () => {
    expect(drawerCss).toContain('.sheet-list__item:disabled');
    expect(drawerCss).toContain('background: var(--player-ov-hair)');
    expect(drawerCss).toContain('background: var(--player-ov-line)');
    expect(drawerCss).toContain('color: var(--player-warn)');
    expect(drawerCss).toContain('background: var(--player-warn-16)');
    expect(drawerCss).not.toMatch(/\.sheet-list[^{]*\{[^}]*--color-bg-/s);
    expect(drawerCss).not.toMatch(/\.sheet-list[^{]*\{[^}]*border-bottom/s);
    // 正控制：死类名跟着版式一起删掉，不留「看着还在生效」的假规则
    expect(drawerCss).not.toContain('.local-scan__item');
    expect(view).not.toContain('local-scan__item');
  });
});

describe('行上文案里的数字跟着主人走（R2/R4：一个参数一个主人）', () => {
  it('睡眠档位列出的就是 `SLEEP_TIMER_MINUTES` 那一张表，外加「播完本集」', () => {
    expect(pane('more')).toContain(
      `${SLEEP_TIMER_MINUTES.join('/')} 分钟，或播完本集`,
    );
  });

  it('抽屉只说「长按画面能呼出」，秒数留给浮层与引导层那两处绑定', () => {
    expect(pane('more')).toContain('暂停态长按画面也能呼出');
  });

  it('片头微调步长取 `SkipMarkSheet` 自己的 `NUDGES`，不在抽屉里另立一档', () => {
    const sheet = read('src', 'components', 'player', 'SkipMarkSheet.vue');
    const declared = /const NUDGES = \[([^\]]*)\]/.exec(sheet);
    expect(declared).not.toBeNull();
    const steps = [
      ...new Set(
        declared![1]
          .split(',')
          .map((raw) => Math.abs(Number.parseInt(raw.trim(), 10))),
      ),
    ].sort((a, b) => a - b);
    expect(steps).toEqual([5, 30]);
    expect(pane('more')).toContain(steps.map((sec) => `±${sec}s`).join(' '));
  });
});

describe('正控制：抽段止于本页签，不会把相邻页签当成通过', () => {
  it('抓到的每一页都非空，且互不越界', () => {
    const more = pane('more');
    expect(more).not.toBe('');
    expect(view).toContain('<template #more>');
    expect(more).not.toContain('<template #av>');
    expect(pane('av')).not.toContain('<template #more>');
    expect(pane('line')).toContain('LineSelector');
    expect(pane('line')).not.toContain('sheet-list__label');
    expect(read('src', 'components', 'player', 'PlayerDrawer.vue')).toContain(
      '<slot name="more" />',
    );
  });
});
