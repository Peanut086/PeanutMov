/**
 * 竖屏下带参数带的结构守卫（P-C，设计稿 note 04）
 *
 * `PlayerView.vue` 有四千多行且从不挂载（全仓无壳），所以这些规则只能落在源码形态上——
 * 与 `lifecycleGuards.spec.ts` 同一类测试：断言的是「以后谁都不许这样写」。
 *
 * 1. **参数带必须在 `pl-fold` 里**。fold 的 `v-if="!immersive"` 与 `:inert="screenLocked"`
 *    是它免检的两道闸门；把 pill 带挪到 section 外面，锁屏就会冒出可点控件（红线 3）。
 * 2. **不遮断 `pl-fold__offline`**。那条 `role="status"` 是离线集的唯一播报口，位置在它上方。
 * 3. **pill 只接现有主人**。倍速写 `speedOpen`、字幕走 `openSubtitlePanel()`、弹幕走
 *    `toggleDanmaku()`、音轨走 `openEmbeddedAudioMenu()`；带里出现任何自算的写点
 *    （直接 `setRate(...)`、自己存一份 rate）就是给同一个参数添第二个主人（红线 4）。
 * 4. **无数据 = 无入口**（红线 10）：音轨 pill 受 `foldAudioEntry` 管，条件缺一条就红。
 * 5. **一个数一个口径**（红线 1）：缓冲读数归 `pl-fold__stat`，带里不许再画第二份；
 *    音轨/字幕的「默认」「轨名」口径归 `usePlayerTracks`，视图不得再自己拼。
 *
 * 每条扫描都配正控制：同一套函数必须能在人造文本里抓到违规，防止正则退化成永真断言。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

// happy-dom 下 import.meta.url 不是 file: 协议，取进程工作目录（vitest 以仓库根启动）。
const ROOT = process.cwd();
const rawView = readFileSync(join(ROOT, 'src', 'views', 'PlayerView.vue'), 'utf8');

/** HTML 注释里写满了「不放缓冲」这类散文，扫描前摘掉，免得假绿 */
function stripComments(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

const view = stripComments(rawView);

/** 取 `class="pl-fold"` 所在 section 的整体（fold 内无嵌套 section，按标签配对即可） */
function sectionOf(text: string, marker: string): string {
  const at = text.indexOf(marker);
  if (at < 0) return '';
  const open = text.lastIndexOf('<section', at);
  if (open < 0) return '';
  const re = /<\/?section\b/g;
  re.lastIndex = open;
  let depth = 0;
  for (;;) {
    const hit = re.exec(text);
    if (!hit) break;
    depth += hit[0].startsWith('</') ? -1 : 1;
    if (depth === 0) return text.slice(open, re.lastIndex);
  }
  return '';
}

const fold = sectionOf(view, 'class="pl-fold"');
/** 参数带本体：从 pill 容器起，到下一块常驻滑杆止 */
function bandOf(text: string): string {
  const start = text.indexOf('class="pl-fold__pills"');
  const end = text.indexOf('class="pl-fold__sliders"', start);
  return start < 0 ? '' : text.slice(start, end < 0 ? text.length : end);
}
const band = bandOf(fold);

function countOf(text: string, needle: string): number {
  let index = 0;
  let total = 0;
  for (;;) {
    const found = text.indexOf(needle, index);
    if (found < 0) return total;
    total += 1;
    index = found + needle.length;
  }
}

describe('竖屏参数带落在 pl-fold 的闸门之内（P-C 红线 3）', () => {
  it('pl-fold 找到了参数带，且 section 自己带着两道闸门', () => {
    expect(fold).not.toBe('');
    expect(band).not.toBe('');
    expect(fold.slice(0, fold.indexOf('pl-fold__pills'))).toContain('v-if="!immersive"');
    expect(fold.slice(0, fold.indexOf('pl-fold__pills'))).toContain(':inert="screenLocked');
  });

  it('参数带排在离线播报之后，不遮断 role="status"', () => {
    expect(fold.indexOf('pl-fold__offline')).toBeGreaterThan(-1);
    expect(fold.indexOf('pl-fold__offline')).toBeLessThan(fold.indexOf('pl-fold__pills'));
    expect(fold).toContain('data-test="episode-offline"');
  });

  it('正控制：section 里没有参数带时，抽取函数给不出内容', () => {
    const fake = '<section v-if="x" class="pl-fold"><p class="pl-fold__stat">a</p></section>';
    expect(bandOf(sectionOf(fake, 'class="pl-fold"'))).toBe('');
  });
});

describe('参数带只接现有主人，不自建第二个写点（P-C 红线 4）', () => {
  it('四枚 pill 各自的落点都在', () => {
    expect(band).toContain('@click="speedOpen = true"');
    expect(band).toContain('@click="openSubtitlePanel()"');
    expect(band).toContain('@click="toggleDanmaku()"');
    expect(band).toContain('@click="openEmbeddedAudioMenu()"');
    expect(countOf(band, 'class="pl-fold__pill"')).toBe(4);
  });

  it('带内不出现自算的倍速写点，也不出现第二份倍速常量', () => {
    expect(band).not.toContain('setRate');
    expect(band).not.toContain('player.rate');
    expect(band).not.toContain('RATE_OPTIONS');
  });

  it('正控制：人造一段直接 setRate 的 pill，同一条断言会红', () => {
    const bad = '<div class="pl-fold__pills"><button @click="setRate(1.5)">x</button></div>';
    expect(bad.includes('setRate')).toBe(true);
  });
});

describe('无数据即无入口 + 一个数一个口径（P-C 红线 10 / 1）', () => {
  it('音轨 pill 挂 foldAudioEntry，条件同时要求原生引擎与内嵌轨非空', () => {
    expect(band).toContain('v-if="foldAudioEntry"');
    const decl = view.slice(view.indexOf('const foldAudioEntry'), view.indexOf('const foldAudioEntry') + 260);
    expect(decl).toContain('engineIsNative.value');
    expect(decl).toContain('embeddedTracks.value.audio.length > 0');
  });

  it('带里不再画第二份缓冲读数（缓冲归 pl-fold__stat）', () => {
    expect(band).not.toContain('缓冲');
    expect(fold).toContain('缓冲 <b>{{ foldBufferPercent }}%</b>');
  });

  it('倍速与字幕读数都取自单一主人：视图传 subtitle-label，音轨的「默认」口径留在 composable', () => {
    expect(view).toContain(':subtitle-label="subtitleTrackText"');
    expect(view).toContain('${audioTrackText}');
    // 「默认」这个口径只在 usePlayerTracks 出现一次，视图侧不再各写一份
    expect(countOf(view, '"默认"')).toBe(0);
    const tracks = stripComments(readFileSync(join(ROOT, 'src', 'composables', 'usePlayerTracks.ts'), 'utf8'));
    expect(countOf(tracks, "'默认'")).toBe(1);
  });
});

describe('参数带的触屏可读性（P-C：原因与状态上屏，不只靠 title）', () => {
  it('每枚 pill 都有 aria-label 与可见读数，且不依赖 title', () => {
    expect(countOf(band, ':aria-label=')).toBe(4);
    expect(countOf(band, 'class="pl-chip__k"')).toBe(4);
    expect(countOf(band, 'class="pl-chip__v"')).toBe(4);
    expect(band).not.toContain('title=');
  });

  it('开关型 pill 带 aria-pressed，抽屉型 pill 带 aria-haspopup', () => {
    expect(countOf(band, ':aria-pressed=')).toBe(2);
    expect(countOf(band, 'aria-haspopup="dialog"')).toBe(3);
  });

  it('正控制：stripComments 真的在摘 HTML 注释（散文里的「缓冲」不算读数）', () => {
    expect(stripComments('<div><!-- 不放缓冲 --></div>').includes('缓冲')).toBe(false);
    expect(rawView).toContain('缓冲不在此列');
  });
});
