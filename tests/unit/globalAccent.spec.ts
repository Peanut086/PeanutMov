/**
 * 全局强调色（X8）的接线契约
 *
 * 颜色数学由 `tests/unit/paletteService.spec.ts` 负责，这里只钉四件会静默失效的事：
 * 1. **默认关**：不开设置，`<html>` 上必须一个变量都没有——「与开启前一致」是这条功能的
 *    全部风险来源，少清一次就会留下半截新配色；
 * 2. **开关往复要清干净**：摘色必须逐格 remove，残留会让关掉后仍带着上一部影片的调子；
 * 3. **换主题要重算**：派生要看页面底色反推明度，`data-theme` 变了不重算就是拿深色的色去配浅底；
 * 4. **兜底只读缓存**：冷启动为了染个色去拉海报字节，等于把用户没要的网络请求挂上启动路径。
 */
import { effectScope, nextTick, type EffectScope } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { __resetGlobalAccent, reportPosterSeed, useGlobalAccent } from '@/composables/useGlobalAccent';
import { useTheme, __resetTheme } from '@/composables/useTheme';
import { GLOBAL_ACCENT_VARS, type PaletteSeed } from '@/services/paletteService';
import { useSettingsStore } from '@/stores/settingsStore';

const h = vi.hoisted(() => ({
  list: vi.fn(),
  peek: vi.fn(),
  forPoster: vi.fn(),
}));

vi.mock('@/services/historyService', () => ({ historyService: { list: h.list } }));
vi.mock('@/services/paletteService', async (importOriginal) => ({
  // 只替掉「要不要联网」那两个入口，派生与应用仍是真的——否则测不到 CTA 那一格有没有落下
  ...(await importOriginal<typeof import('@/services/paletteService')>()),
  peekPalette: h.peek,
  paletteForPoster: h.forPoster,
}));

/** 一张够饱和的海报：派生结果必然偏离出厂琥珀金，才看得出有没有真的落色 */
const SEED: PaletteSeed = { h: 205, s: 0.85, l: 0.5 };
const AMBER = '#f0a82e';

let scope: EffectScope | null = null;

function root(): HTMLElement {
  return document.documentElement;
}

function accentProps(): Record<string, string> {
  const el = root();
  const out: Record<string, string> = {};
  for (const name of GLOBAL_ACCENT_VARS) out[name] = el.style.getPropertyValue(name);
  return out;
}

/** 起一个「App 根部」：组件外调用靠 effectScope 托管 watcher，用例结束才摘得掉 */
function mountRoot(): void {
  scope = effectScope();
  scope.run(() => useGlobalAccent());
}

async function settle(): Promise<void> {
  await nextTick();
  await flushPromises();
}

async function setEnabled(value: boolean): Promise<void> {
  await useSettingsStore().update({ accentFromPoster: value });
  await settle();
}

beforeEach(async () => {
  setActivePinia(createPinia());
  __resetGlobalAccent();
  __resetTheme();
  // happy-dom 不加载 CSS，`getComputedStyle` 会给出一个与主题无关的白色默认值，
  // 派生就永远按同一个底色走。这里按 `data-theme` 桩出真实的页面底色，
  // 「换主题重算」才有可观测的差别（与 useScopedPalette 那边同一口径）
  vi.stubGlobal('getComputedStyle', (el: Element) => ({
    backgroundColor: el.getAttribute('data-theme') === 'light' ? 'rgb(237, 239, 243)' : 'rgb(0, 0, 0)',
  }));
  h.list.mockReset();
  h.peek.mockReset();
  h.forPoster.mockReset();
  h.list.mockResolvedValue([{ posterUrl: 'https://cdn.example.com/p.jpg', sourceId: 's1' }]);
  h.peek.mockResolvedValue({ known: false, seed: null });
  h.forPoster.mockResolvedValue(SEED);
  await useSettingsStore().load();
});

afterEach(() => {
  scope?.stop();
  scope = null;
  __resetGlobalAccent();
  vi.unstubAllGlobals();
});

describe('useGlobalAccent · 默认关与开关往复', () => {
  it('设置没打开时，公布过主色也不往 `<html>` 落一格（与开启前逐字节一致）', async () => {
    mountRoot();
    reportPosterSeed(SEED);
    await settle();

    for (const [name, value] of Object.entries(accentProps())) expect(value, name).toBe('');
    expect(root().dataset.accent).toBeUndefined();
    // 关着就不该去问历史：一次数据库读都不发
    expect(h.list).not.toHaveBeenCalled();
  });

  it('打开后整站挂上海报派生的品牌族，含主 CTA 渐变与 data-accent 标记', async () => {
    await setEnabled(true);
    reportPosterSeed(SEED);
    mountRoot();
    await settle();

    const props = accentProps();
    expect(Object.keys(props)).toHaveLength(GLOBAL_ACCENT_VARS.length);
    for (const [name, value] of Object.entries(props)) expect(value, name).not.toBe('');
    expect(props['--color-brand']).not.toBe(AMBER);
    expect(props['--gradient-brand-cta']).toContain('linear-gradient(135deg');
    expect(root().dataset.accent).toBe('poster');
  });

  it('关回去时十一格与标记一起摘净，不留上一部影片的残色', async () => {
    await setEnabled(true);
    reportPosterSeed(SEED);
    mountRoot();
    await settle();
    expect(root().style.getPropertyValue('--color-brand')).not.toBe('');

    await setEnabled(false);

    for (const [name, value] of Object.entries(accentProps())) expect(value, name).toBe('');
    expect(root().dataset.accent).toBeUndefined();
  });

  it('判定为灰调（主色为 null）时保持出厂品牌色，不凑一个假主色', async () => {
    await setEnabled(true);
    reportPosterSeed(null);
    mountRoot();
    await settle();

    expect(root().style.getPropertyValue('--color-brand')).toBe('');
    expect(root().dataset.accent).toBeUndefined();
  });
});

describe('useGlobalAccent · 主题与来源优先级', () => {
  it('换主题按新的页面底色重算，而不是沿用深色那一套明度', async () => {
    useTheme().setMode('dark');
    await setEnabled(true);
    reportPosterSeed(SEED);
    mountRoot();
    await settle();

    // 比对文字级那一格：填充色是按「按钮上的字」反推的，与页面底色无关，深浅两套一样；
    // 只有落在页面底色上的文字色才必须跟着底色重算
    const read = () => root().style.getPropertyValue('--color-brand-text');
    const dark = read();
    expect(root().dataset.theme).toBe('dark');
    useTheme().setMode('light');
    await settle();
    const light = read();

    expect(root().dataset.theme).toBe('light');
    expect(dark).not.toBe('');
    expect(light).not.toBe('');
    expect(light).not.toBe(dark);
  });

  it('冷启动没有页面解算过：退到最近一条历史的海报，且只读缓存', async () => {
    h.peek.mockResolvedValue({ known: true, seed: SEED });
    await setEnabled(true);
    mountRoot();
    await settle();

    expect(h.list).toHaveBeenCalledWith({ limit: 1 });
    expect(h.peek).toHaveBeenCalledWith('https://cdn.example.com/p.jpg');
    // 关键边界：兜底走的是 `peekPalette`，绝不能为了染色去解码取字节
    expect(h.forPoster).not.toHaveBeenCalled();
    expect(root().style.getPropertyValue('--color-brand')).not.toBe('');
  });

  it('缓存没命中就不染色，而且反复开合只探一次库', async () => {
    await setEnabled(true);
    mountRoot();
    await settle();

    await setEnabled(false);
    await setEnabled(true);
    await settle();

    expect(h.list).toHaveBeenCalledTimes(1);
    expect(root().style.getPropertyValue('--color-brand')).toBe('');
  });

  it('页面解算过之后以页面为准：灰调结论不许被历史兜底偷偷顶回来', async () => {
    h.peek.mockResolvedValue({ known: true, seed: SEED });
    await setEnabled(true);
    mountRoot();
    await settle();
    expect(root().style.getPropertyValue('--color-brand')).not.toBe('');

    reportPosterSeed(null);
    await settle();

    expect(root().style.getPropertyValue('--color-brand')).toBe('');
    expect(root().dataset.accent).toBeUndefined();
  });
});
