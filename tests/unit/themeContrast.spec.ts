/**
 * P2-04：主题 Token 对比度门禁（WCAG 2.1 §1.4.3 实测）
 *
 * 背景：EXT-06 评审 REV-35 只做了「颜色 token 化」，`tokens.css` 里的对比度注释
 * （tertiary 4.7:1、light tertiary 6.2:1、brand 配白字 4.6:1）从未实测。本文件把它们
 * 变成可执行断言 —— 直接从 `src/styles/tokens.css` 取色计算，注释与代码不可能再各说各话。
 *
 * 阈值口径：
 * - 正文级文字（含弱化文字）压在四套底色上 ≥ 4.5:1；
 * - `--color-text-disabled` 属「非活动 UI 组件」，1.4.3 明确豁免正文阈值，
 *   但置灰按钮文案仍需可辨认，取项目自定的 ≥ 3.0:1 下限（不是 WCAG 要求）；
 * - 填充上的标签（主 CTA / 品牌底 / 警示底）≥ 4.5:1，渐变按每个色标分别判定。
 *
 * 环境无关：不依赖浏览器与 CSS 引擎，纯解析 + 计算，node/jsdom 皆可跑。
 */
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

// happy-dom 下 import.meta.url 不是 file: 协议，取进程工作目录（vitest 以仓库根启动）；
// 由下面「读到了 tokens.css」那条断言拦住取错目录的情况。
const TOKENS_PATH = resolve(process.cwd(), 'src/styles/tokens.css');
expect(existsSync(TOKENS_PATH), `未找到 ${TOKENS_PATH}`).toBe(true);
const css = readFileSync(TOKENS_PATH, 'utf8');

/** 取某个选择器块的正文（大括号配对，含嵌套的 `linear-gradient(...)` 换行） */
function blockOf(selector: string): string {
  const at = css.indexOf(selector);
  expect(at, `tokens.css 里找不到 ${selector}`).toBeGreaterThanOrEqual(0);
  const open = css.indexOf('{', at);
  let depth = 0;
  let close = open;
  for (; close < css.length; close += 1) {
    if (css[close] === '{') depth += 1;
    else if (css[close] === '}') {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  return css.slice(open + 1, close);
}

/** 把块内 `--token: value;` 收成映射（值保持原样，var 引用后续解析） */
function declarationsOf(selector: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const match of blockOf(selector).matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
    map[match[1]!] = match[2]!.trim();
  }
  return map;
}

const THEMES = {
  dark: declarationsOf('[data-theme="dark"]'),
  light: declarationsOf('[data-theme="light"]'),
} as const;

type ThemeName = keyof typeof THEMES;

/** 解析 `var()` 别名（如 dark 的 `--gradient-brand-cta: var(--gradient-brand)`），最多追 4 层 */
function valueOf(theme: ThemeName, token: string): string {
  let value = THEMES[theme][token] ?? '';
  for (let i = 0; i < 4; i += 1) {
    const ref = value.match(/^var\((--[\w-]+)\)$/);
    if (!ref) break;
    value = THEMES[theme][ref[1]!] ?? '';
  }
  return value;
}

function hexOf(theme: ThemeName, token: string): string {
  const raw = valueOf(theme, token);
  const hex = raw.match(/^#([0-9a-f]{6}|[0-9a-f]{3})$/i);
  expect(hex, `${theme} 主题下 ${token} 不是 6/3 位 hex：${raw}`).toBeTruthy();
  return raw.toLowerCase();
}

function stopsOf(theme: ThemeName, token: string): string[] {
  const stops = valueOf(theme, token).match(/#[0-9a-f]{6}/gi) ?? [];
  expect(stops.length, `${theme} 主题下 ${token} 未解析出色标`).toBeGreaterThan(0);
  return stops.map((s) => s.toLowerCase());
}

/** WCAG 2.1 相对亮度 */
function relativeLuminance(color: string): number {
  const hex = color.replace('#', '');
  const full = hex.length === 3 ? hex.split('').map((c) => c + c).join('') : hex;
  const channels = [0, 2, 4].map((i) => Number.parseInt(full.slice(i, i + 2), 16) / 255);
  const linear = channels.map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** 断言并给出「哪一对、实测多少」的可读失败信息（vitest 的自定义消息在第二个参数） */
function expectRatio(fg: string, bg: string, min: number, label: string): void {
  const actual = Number(contrast(fg, bg).toFixed(2));
  expect(actual, `${label} = ${actual}:1（需 ≥${min}:1）`).toBeGreaterThanOrEqual(min);
}

const SURFACES = [
  '--color-bg-base',
  '--color-bg-surface',
  '--color-bg-elevated',
  '--color-bg-pressed',
] as const;

const BODY_TEXT_TOKENS = [
  '--color-text-primary',
  '--color-text-secondary',
  // 弱化文字：节目单「已回看 / 已错过」、计数徽标、说明文案都走这两档
  '--color-text-tertiary',
  '--color-brand-text',
  '--color-success',
  '--color-warning',
  '--color-danger',
  '--color-info',
] as const;

for (const theme of Object.keys(THEMES) as ThemeName[]) {
  describe(`${theme} 主题`, () => {
    it('正文级文字压在四套底色上均 ≥ 4.5:1', () => {
      for (const fg of BODY_TEXT_TOKENS) {
        for (const bg of SURFACES) {
          expectRatio(
            hexOf(theme, fg),
            hexOf(theme, bg),
            4.5,
            `${theme} ${fg} on ${bg}`,
          );
        }
      }
    });

    it('置灰文字保留 ≥ 3.0:1 下限（1.4.3 豁免正文阈值，项目自定可辨认下限）', () => {
      for (const bg of SURFACES) {
        expectRatio(
          hexOf(theme, '--color-text-disabled'),
          hexOf(theme, bg),
          3,
          `${theme} --color-text-disabled on ${bg}`,
        );
      }
    });

    it('文字层级严格递减（primary > secondary > tertiary > disabled）', () => {
      const onSurface = (token: string) =>
        contrast(hexOf(theme, token), hexOf(theme, '--color-bg-surface'));
      const tiers = [
        '--color-text-primary',
        '--color-text-secondary',
        '--color-text-tertiary',
        '--color-text-disabled',
      ].map(onSurface);
      tiers.forEach((value, index) => {
        if (index === 0) return;
        expect(value, `${theme} 第 ${index} 档未比上一档更弱`).toBeLessThan(tiers[index - 1]!);
      });
    });

    it('填充上的标签 ≥ 4.5:1（品牌底 / 警示底 / 主 CTA 渐变的每个色标）', () => {
      const onBrand = hexOf(theme, '--color-text-on-brand');
      expectRatio(onBrand, hexOf(theme, '--color-brand'), 4.5, `${theme} on-brand on --color-brand`);
      expectRatio(onBrand, hexOf(theme, '--color-warning'), 4.5, `${theme} on-brand on --color-warning`);
      const ink = hexOf(theme, '--color-brand-ink');
      for (const [index, stop] of stopsOf(theme, '--gradient-brand-cta').entries()) {
        expectRatio(ink, stop, 4.5, `${theme} brand-ink on --gradient-brand-cta[${index}]`);
      }
    });
  });
}
