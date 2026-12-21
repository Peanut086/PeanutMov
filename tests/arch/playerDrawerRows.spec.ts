/**
 * 播放抽屉行项的同源守卫
 *
 * P-G 定了「更多 / 音画」两页的行集合（16 + 6）；分组卡片改版只重排读法：
 * 按语义分成三组卡片、删掉写给开发者看的说明、能力闸门退成「不可用时才出现的短原因」。
 * 这类「只动皮」的批次最怕顺手改判据，所以把对账钉在源码形态上：
 *
 * 1. **行计数**：更多 16 行、音画 6 行，分布在三组卡片里；
 * 2. **条件表达式一个字不动**：既有 `v-if` 与 `:disabled` 逐字保留，
 *    `ToggleSwitch` 的原生引擎闸门（`:disabled="!engineIsNative"`）仍是两颗；
 * 3. **入口钩子保留**：`open-more-sheet` / `open-audio-tracks` / `open-subtitle-tracks`；
 * 4. **倍速与锁屏不进抽屉**：P-C 把倍速放回底栏与竖屏参数带就地弹层，锁屏是壳层状态；
 * 5. **闸门只说真话**：投屏只在明确不支持时给原因，探测中不出现；原生引擎的「需原生引擎」
 *    只在不可用时出现，可用时不占位；
 * 6. **行上文案不再复述参数表**：睡眠档位、片头微调步长、手势条数留在各自主人那里；
 * 7. **字幕/音轨行的读数来自 composable**：X11 之后「字幕开没开」有两个真相源候选（内嵌轨与
 *    外挂轨），视图再自己推一遍就会和顶栏 chip 打架（12-21 立为缺陷）。
 *
 * 每条扫描都配正控制，防止锚点字符串失配时把「抓不到」当成「通过」。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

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
  'A-B 复读',
  '台词搜索',
  '睡眠定时',
  '后台播放',
  '纯音频',
  '收藏',
  '投屏',
  '画中画',
  '手势说明',
];

const AV_ROWS = ['画质', '画面比例', '字幕', '音轨', '弹幕设置', '弹幕样式'];

describe('行计数与分组卡片（只动读法，行集合不动）', () => {
  it('更多 16 行、音画 6 行，各分三组卡片', () => {
    const more = pane('more');
    const av = pane('av');
    expect(more).not.toBe('');
    expect(av).not.toBe('');
    expect(countOf(more, 'sheet-list__label')).toBe(16);
    expect(countOf(av, 'sheet-list__label')).toBe(6);
    expect(countOf(more, 'class="sheet-group"')).toBe(3);
    expect(countOf(av, 'class="sheet-group"')).toBe(3);
    expect(countOf(more, 'class="sheet-list"')).toBe(3);
    expect(countOf(av, 'class="sheet-list"')).toBe(3);
    for (const title of ['播放', '内容', '工具']) {
      expect(more).toContain(`>${title}</h3>`);
    }
    for (const title of ['画面', '字幕与音轨', '弹幕']) {
      expect(av).toContain(`>${title}</h3>`);
    }
    // 说明句已瘦身：更多剩 9 条短注（含自检结论与复读/台词各一条），音画页不再有说明句
    expect(countOf(more, 'sheet-list__note')).toBe(9);
    expect(countOf(av, 'sheet-list__note')).toBe(0);
    expect(countOf(more, 'sheet-list__desc')).toBe(0);
  });

  it('行名逐字对账：16 + 6 个名字都在，且没有第十七种说法', () => {
    const more = pane('more');
    const av = pane('av');
    for (const name of MORE_ROWS) expect(more).toContain(name);
    for (const name of AV_ROWS) expect(av).toContain(name);
    // 正控制：抽屉里没有「清晰度」第二入口，也没有「换源」这类串页的动作名
    expect(more).not.toContain('清晰度');
    expect(av).not.toContain('换一条线路');
  });

  it('设计稿旁白与开发口径已撤出抽屉', () => {
    const more = pane('more');
    const av = pane('av');
    expect(more).not.toContain('pl-pane__note');
    expect(av).not.toContain('pl-pane__note');
    expect(more).not.toContain('能力归属');
    expect(more).not.toContain('写入节拍');
    expect(more).not.toContain('两个入口');
    expect(av).not.toContain('内置内核');
  });
});

describe('显隐与禁用条件一个字不动（红线 1）', () => {
  it('五处既有条件仍在原来的页签上', () => {
    expect(pane('more')).toContain('v-if="canScanLocalFile"');
    expect(pane('more')).toContain('v-if="pipSupported"');
    expect(pane('av')).toContain('v-if="engineIsNative"');
    expect(pane('av')).toContain('v-if="danmakuSettings.enabled"');
    expect(pane('ep')).toContain('v-if="epTotal > 1"');
    expect(countOf(pane('more'), 'v-if=')).toBe(6);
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
    // 行名才算入口：只钉 `>` 与 `<` 之间的裸词
    expect(drawer).not.toMatch(/>\s*倍速\s*(?:<|{{)/);
    expect(drawer).not.toMatch(/>\s*锁屏\s*(?:<|{{)/);
    expect(countOf(pane('more'), '<ToggleSwitch')).toBe(2);
  });

  it('正控制：倍速入口确实在底栏与竖屏参数带，不在抽屉（改动没有把它删掉）', () => {
    expect(view).toContain('data-test="fold-pill-rate"');
    expect(view).toContain('@click="speedOpen = true"');
  });
});

describe('闸门只说真话（红线 10 + 触屏没有 title）', () => {
  it('投屏只在明确不支持时给原因：探测中（null）整颗不出现', () => {
    const more = pane('more');
    expect(more).toContain('v-if="castSupported === false"');
    expect(more).not.toContain('castSupported === null');
    expect(more).not.toContain('castSupported === true');
  });

  it('不再使用黄/灰胶囊徽标；原因只在不可用时出现', () => {
    const more = pane('more');
    const av = pane('av');
    expect(countOf(more, 'sheet-list__gate')).toBe(0);
    expect(countOf(av, 'sheet-list__gate')).toBe(0);
    // 更多页三颗原因：两颗开关的原生引擎闸门 + 投屏不支持
    expect(countOf(more, 'sheet-list__reason')).toBe(3);
    expect(countOf(av, 'sheet-list__reason')).toBe(0);
    // 原生引擎：两颗开关的「需原生引擎」只在不可用时出现，可用时不占位
    expect(countOf(pane('more'), 'engineIsNative ? "" : "需原生引擎"')).toBe(2);
    expect(more).not.toContain('仅原生');
    // 行本就按条件显隐的，不再给「需平台支持 / 需本机成品 / 需弹幕已开」这类冗余徽标
    expect(more).not.toContain('需平台支持');
    expect(more).not.toContain('需本机成品');
    expect(av).not.toContain('需弹幕已开');
  });

  it('手势说明既不写死条数也不写死秒数：清单与阈值都由浮层那一份主人 owns', () => {
    expect(pane('more')).toMatch(/手势与键盘快捷键/);
    expect(pane('more')).not.toMatch(/共\s*\d+\s*[条项]/);
    expect(pane('more')).not.toMatch(/长按\s*\d+\s*秒/);
  });
});

describe('版式改动只落在岛内 token（恒定暗色，不随浅色皮肤翻转）', () => {
  it('分组卡片与分隔线取叠色档，不取主题背景长名', () => {
    expect(drawerCss).toContain('.sheet-group');
    expect(drawerCss).toContain('.sheet-group__title');
    expect(drawerCss).toContain('.sheet-list__item:disabled');
    expect(drawerCss).toContain('background: var(--player-ov-hair)');
    expect(drawerCss).toContain('background: var(--player-ov-line)');
    expect(drawerCss).toContain('border-top: 1px solid var(--player-ov-line)');
    expect(drawerCss).toContain('color: var(--player-warn)');
    expect(drawerCss).not.toMatch(/\.sheet-list[^{]*\{[^}]*--color-bg-/s);
    expect(drawerCss).not.toMatch(/\.sheet-list[^{]*\{[^}]*border-bottom/s);
    // 正控制：死类名跟着版式一起删掉，不留「看着还在生效」的假规则
    expect(drawerCss).not.toContain('.sheet-list__gate');
    expect(drawerCss).not.toContain('.local-scan__item');
    expect(view).not.toContain('local-scan__item');
  });
});

describe('行上文案不再复述参数表（一个参数一个主人）', () => {
  it('睡眠档位只留在 SleepTimerSheet 那一张表，抽屉不再逐档列出', () => {
    expect(pane('more')).not.toContain('15/30/45/60/90');
    expect(read('src', 'components', 'player', 'SleepTimerSheet.vue')).toContain(
      'SLEEP_TIMER_MINUTES',
    );
  });

  it('片头微调步长留在 SkipMarkSheet 的 NUDGES，抽屉不复述 ±5s ±30s', () => {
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
    expect(pane('more')).not.toMatch(/±\d+s/);
  });
});

describe('字幕行的读数与顶栏同源（X11 尾巴，12-21）', () => {
  /** 某一行的本体：从行名到它的箭头图标，避免把相邻行的「已开启」一起算进来 */
  function row(label: string): string {
    const av = pane('av');
    const start = av.indexOf(`>${label}</span>`);
    const end = av.indexOf('sheet-list__chev', start);
    return start < 0 || end < 0 ? '' : av.slice(start, end);
  }

  it('字幕行读数取 `subtitleTrackText`，高亮仍取 `subtitleOn`', () => {
    const subtitle = row('字幕');
    expect(subtitle).not.toBe('');
    expect(subtitle).toContain('{{ subtitleTrackText }}');
    expect(subtitle).toContain("'sheet-list__value--on': subtitleOn");
    // 正控制：这一行不许再自己写一套开关态文案——同一个事实三处说法，正是 12-21 那条
    // 「pill 报关、画面上有字」的同类病灶
    expect(subtitle).not.toContain('已开启');
    expect(subtitle).not.toContain('未开启');
  });

  it('音轨行同口径：读数来自 `audioTrackText`，不是又一份自行推导', () => {
    const audio = row('音轨');
    expect(audio).not.toBe('');
    expect(audio).toContain('audioTrackText');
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
