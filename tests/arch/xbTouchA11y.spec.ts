/**
 * 触控热区与无障碍通道的形态守卫（X-B）
 *
 * 这批改动的共同点是「**看不出来坏**」：热区被裁、描述节点被 display:none、过渡写死字面
 * 时长，界面照常渲染，只有手指和读屏软件知道。所以规则只能落在源码形态上——
 * 与 `foldParamBand.spec.ts` 同一类测试，断言的是「以后谁都不许这样写回去」。
 *
 * 1. **撑开的热区必须留得住**：选集弹层三枚键（全选 / 清晰度 / 集数格）视觉尺寸不变，
 *    靠 `::after` 补到 `--touch-min`；基块没有 `position: relative` 伪元素就不贴着它，
 *    键自身写了 `overflow: hidden` 则热区被裁——两种都是静默失效。
 * 2. **描述节点必须在无障碍树里**：`:title` 触屏拿不到，补的 `aria-describedby` 指向
 *    `.sr-only` 节点；`.sr-only` 若退化成 `display:none` / `visibility:hidden`，
 *    描述与节点一起从读屏里消失，等于白改。
 * 3. **describedby 不能指空**：每个引用值在同文件必须有承载 id（模板字面量按原样配对）。
 * 4. **弹层进出场的过渡吃令牌**：弹幕样式板的位移/透明度过渡不写字面毫秒，
 *    否则 `--duration-*` 的减少动态归零档管不到它。
 * 5. **只有数字的格子要有可读名**：集数格面上就是一个数字，读屏念出的内容全靠
 *    `aria-label`；热区改动若顺手把 label 换成可见文本，可访问名当场退化成「1」。
 *
 * 每条扫描都配正控制：同一套函数必须能在人造文本里抓到违规，防止正则退化成永真断言。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

// happy-dom 下 import.meta.url 不是 file: 协议，取进程工作目录（vitest 以仓库根启动）。
const ROOT = process.cwd();
const read = (...parts: string[]): string => readFileSync(join(ROOT, ...parts), 'utf8');

/** CSS 注释里写满了「不外扩」这类散文，扫描前摘掉，免得假绿 */
function stripCssComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ');
}

/** 取某个选择器自己的规则体（只认行首选择器，`a, b {` 这种并列块同样命中） */
function ruleBody(css: string, selector: string): string {
  const at = css.indexOf(`\n${selector} {`);
  if (at < 0) return '';
  const open = css.indexOf('{', at);
  const close = css.indexOf('}', open);
  return close < 0 ? '' : css.slice(open + 1, close);
}

const pickerCss = stripCssComments(
  ruleScope(read('src', 'components', 'download', 'EpisodePickerSheet.vue')),
);
const globalCss = stripCssComments(read('src', 'styles', 'global.css'));
const panelCss = stripCssComments(
  ruleScope(read('src', 'components', 'player', 'DanmakuStylePanel.vue')),
);
const pickerRaw = read('src', 'components', 'download', 'EpisodePickerSheet.vue');
const integrityRaw = read('src', 'components', 'download', 'DownloadItem.vue');
const controlsRaw = read('src', 'components', 'player', 'PlayerControls.vue');

/** SFC 的 `<style>` 段（本仓库的组件都只有一块 scoped 样式） */
function ruleScope(sfc: string): string {
  const at = sfc.indexOf('<style');
  return at < 0 ? '' : sfc.slice(at);
}

/** 摘掉模板注释：注释里的 class 名会让「有没有热区规则」判错 */
function stripHtmlComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, ' ');
}

/** 模板里所有 `aria-label` 的字面值（插值保持原样，按字面比） */
function namesWithAriaLabel(template: string): string[] {
  return [...template.matchAll(/:?aria-label="([^"]+)"/g)].map((m) => m[1] as string);
}

/** 选集弹层里靠伪元素补热区的三枚键 */
const keys = ['.picker-head__all', '.picker-quality__chip', '.picker-chip'];

describe('X-B 触控热区', () => {
  keys.forEach((sel) => {
    it(`${sel} 有贴着自身的 --touch-min 热区`, () => {
      const own = ruleBody(pickerCss, sel);
      // 锚点自证：规则体抓不到就是文件结构变了，不许把「抓不到」判成通过
      expect(own, `${sel} 规则体未命中`).not.toBe('');
      expect(own).toMatch(/position:\s*relative/);
      expect(own).not.toMatch(/overflow:\s*hidden/);

      const after = ruleBody(pickerCss, `${sel}::after`);
      expect(after, `${sel}::after 规则体未命中`).not.toBe('');
      expect(after).toMatch(/height:\s*var\(--touch-min\)/);
    });
  });

  it('正控制：缺 ::after 或缺 position 的写法必须判红', () => {
    const fake = [
      '',
      '.a {',
      '  min-height: 32px;',
      '}',
      '.a::after {',
      '  content: "";',
      '  height: 44px;',
      '}',
      '.b {',
      '  position: relative;',
      '  overflow: hidden;',
      '}',
    ].join('\n');
    const a = ruleBody(fake, '.a');
    expect(a).not.toMatch(/position:\s*relative/);
    expect(ruleBody(fake, '.a::after')).not.toMatch(/height:\s*var\(--touch-min\)/);
    expect(ruleBody(fake, '.b')).toMatch(/overflow:\s*hidden/);
    expect(ruleBody(fake, '.b::after')).toBe('');
  });
});

describe('X-B 无障碍描述通道', () => {
  it('集数格的可读名不只数字：选集按钮自带「第 N 集」aria-label', () => {
    const labels = namesWithAriaLabel(stripHtmlComments(pickerRaw));
    expect(labels.length, '锚点未命中：模板里没抓到 aria-label').toBeGreaterThan(0);
    // 格子上只有一个数字，读屏全靠这条 label 说清是哪一集
    expect(labels.some((l) => l.includes('第 ${ep.number} 集'))).toBe(true);
  });

  it('正控制：裸数字的可读名判红', () => {
    const fake = '<button :aria-label="`${ep.number}`">{{ ep.number }}</button>';
    expect(namesWithAriaLabel(fake).some((l) => l.includes('第'))).toBe(false);
  });


  it('.sr-only 留在无障碍树里（不是 display:none / visibility:hidden）', () => {
    const body = ruleBody(globalCss, '.sr-only');
    expect(body, '.sr-only 规则体未命中').not.toBe('');
    expect(body).toMatch(/width:\s*1px/);
    expect(body).not.toMatch(/display:\s*none/);
    expect(body).not.toMatch(/visibility:\s*hidden/);
  });

  const sources = [
    { name: 'DownloadItem', raw: integrityRaw },
    { name: 'PlayerControls', raw: controlsRaw },
  ];

  sources.forEach(({ name, raw }) => {
    it(`${name} 的 aria-describedby 都指得到实际节点`, () => {
      const template = stripHtmlComments(raw);
      const refs = [...template.matchAll(/:?aria-describedby="([^"]+)"/g)].map((m) => m[1] as string);
      expect(refs.length, `${name} 没抓到 aria-describedby`).toBeGreaterThan(0);
      refs.forEach((ref) => {
        const hosted = new RegExp(`:?id="${ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`);
        expect(template, `${name} 的 ${ref} 没有承载节点`).toMatch(hosted);
      });
    });
  });

  it('正控制：指空的 describedby 判红', () => {
    const fake = '<span aria-describedby="ghost-note">文本</span>';
    expect(fake).toMatch(/:?aria-describedby="([^"]+)"/);
    expect(fake).not.toMatch(/:?id="ghost-note"/);
  });
});

describe('X-B 动效吃令牌', () => {
  it('弹幕样式板的过渡不写字面毫秒', () => {
    const transitions = [...panelCss.matchAll(/transition:[^;]+/g)].map((m) => m[0] as string);
    expect(transitions.length, '没抓到任何 transition，锚点失效').toBeGreaterThan(0);
    transitions.forEach((line) => {
      expect(line, `字面时长回流：${line}`).not.toMatch(/\b\d+m?s\b/);
      expect(line).toMatch(/var\(--duration-/);
    });
  });

  it('正控制：200ms 字面写法判红', () => {
    const fake = '.x-enter-active { transition: opacity 200ms ease; }';
    const line = /transition:[^;]+/.exec(fake)?.[0] ?? '';
    expect(line).toMatch(/\b\d+m?s\b/);
    expect(line).not.toMatch(/var\(--duration-/);
  });
});

/** 选集弹层的键同时受 E3 拖选管辖：拖选靠 elementFromPoint 命中，热区不能改变归属 */
describe('X-B 与 E3 拖选不互踩', () => {
  it('热区只纵向撑，横向不外扩', () => {
    keys.forEach((sel) => {
      const after = ruleBody(pickerCss, `${sel}::after`);
      expect(after).toMatch(/right:\s*0/);
      expect(after).toMatch(/left:\s*0/);
    });
  });

  it('正控制：左右负值会吞邻格命中', () => {
    const fake = ['', '.picker-chip::after {', '  left: -8px;', '  right: -8px;', '}'].join('\n');
    const body = ruleBody(fake, '.picker-chip::after');
    expect(body, '锚点未命中，正控制失效').not.toBe('');
    expect(body).toMatch(/left:\s*-8px/);
  });
});
