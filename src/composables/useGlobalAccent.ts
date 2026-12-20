/**
 * 全局强调色（X8）：把当前影片的海报主色提升为整站强调色
 *
 * 与 `useScopedPalette` 是刻意相反的两件事：那边只染页面子树，首页与 TabBar 保持出厂琥珀金
 * （避免 App 的身份色被每部影片冲淡）；这边由用户主动打开设置，把同一份派生结果挂到
 * `<html>`，让首页、底栏、设置页一起跟着走。关闭时本模块不落任何变量、不发任何请求——
 * 整站与开启前逐字节一致。
 *
 * 主色的来源按优先级有两级：
 * 1. 会话内最近一次**解算完成**的海报主色（详情页 / 播放页经 `reportPosterSeed` 递出来）；
 * 2. 还没有任何页面解算过（刚开 App、或开开关时正停在设置页）：退到最近一条历史的海报，
 *    且**只读缓存**（`peekPalette`）——为了染个色去拉海报字节，等于把用户没要的网络开销
 *    挂到启动路径上，与色相墙「整墙只读 IndexedDB」是同一条纪律。
 * 两级都拿不到（灰调海报、缓存未命中、没有历史）就保持出厂品牌色，不凑一个假主色。
 *
 * 覆盖面是 Token 层：`<html>` 上那 11 格品牌族变量跟随海报，凡是通过 `var(--color-brand*)`
 * 取色的界面一起走。写成琥珀字面量的地方（播放器岛条 `player-chrome.css` / SeekBar、
 * 首页与搜索页的少量装饰层）以及 `tokens.css` 里的出厂定义不跟随——那是刻意留的底色，
 * 否则关掉开关后就没有「默认琥珀金」可回。
 */
import { computed, ref, watch, type ComputedRef } from 'vue';

import { useTheme } from '@/composables/useTheme';
import { historyService } from '@/services/historyService';
import {
  applyGlobalAccent,
  clearGlobalAccent,
  peekPalette,
  type PaletteSeed,
} from '@/services/paletteService';
import { logger } from '@/shared/logger';
import { useSettingsStore } from '@/stores/settingsStore';

/** 会话内最近一次解算出的海报主色；`null` 是「解算过了，但它不适合染色」 */
const sessionSeed = ref<PaletteSeed | null>(null);
/**
 * 页面是否已经解算过一次。灰调海报递来的 `null` 也是有效结论，必须与「还没解算过」分开——
 * 混在一起的话，进了一部灰海报的片子，全局色会退回历史兜底那部，等于偷偷换了一部影片。
 * 这是响应式的而不是普通布尔：它是主色取哪一级的唯一判据，不 tracking 就换不动。
 */
const published = ref(false);
/** 冷启动兜底：最近一条历史海报在缓存里的主色（不联网补取） */
const coldSeed = ref<PaletteSeed | null>(null);
/** 兜底只查一次：开关反复开合不该反复读历史 */
let coldProbed = false;

/** 由 `useScopedPalette` 在海报解算完成后调用（加载途中的中间态不递，避免全局色闪回出厂色） */
export function reportPosterSeed(seed: PaletteSeed | null): void {
  published.value = true;
  sessionSeed.value = seed;
}

async function probeColdSeed(): Promise<void> {
  coldProbed = true;
  try {
    const [latest] = await historyService.list({ limit: 1 });
    const peek = await peekPalette(latest?.posterUrl);
    if (peek.known) coldSeed.value = peek.seed;
  } catch (e) {
    // 拿不到主色只是「这次不染色」，没有任何用户可见后果，不值得报一条 W
    logger.debug('全局强调色兜底取色失败', { error: (e as Error)?.message ?? String(e) });
  }
}

/**
 * 主题（`<html data-theme>`）与主色共用同一份派生数学，而派生要看页面底色反推明度，
 * 所以换主题必须重算——沿用 `useScopedPalette` 里 `watch(resolved, apply)` 的同一条理由。
 *
 * 派生必须建在这一次调用自己的作用域里，不能提到模块顶层：Vue 3.5 的 computed 只在
 * **有订阅者时**才维护依赖链，模块级那份会在根作用域销毁后停在旧值，之后无论页面递来
 * 什么主色都再也不会重算。
 */
export function useGlobalAccent(): { seed: ComputedRef<PaletteSeed | null> } {
  const settings = useSettingsStore();
  const { resolved } = useTheme();
  const enabled = computed(() => settings.settings?.accentFromPoster === true);
  const activeSeed = computed(() => (published.value ? sessionSeed.value : coldSeed.value));

  function sync(): void {
    const el = typeof document === 'undefined' ? null : document.documentElement;
    if (!el) return;
    if (!enabled.value || !applyGlobalAccent(el, activeSeed.value)) clearGlobalAccent(el);
    if (enabled.value && !published.value && !coldProbed) void probeColdSeed();
  }

  watch([enabled, activeSeed, resolved], sync, { immediate: true });

  return { seed: activeSeed };
}

/** 测试辅助：清空模块级状态与 `<html>` 上的落点，避免用例互相串色 */
export function __resetGlobalAccent(): void {
  sessionSeed.value = null;
  coldSeed.value = null;
  published.value = false;
  coldProbed = false;
  if (typeof document !== 'undefined') clearGlobalAccent(document.documentElement);
}
