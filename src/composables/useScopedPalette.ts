/**
 * 作用域动态染色（详情页 / 播放页）
 *
 * 把海报主色派生出的品牌变量挂到页面根节点上，只影响该子树——
 * 首页与 TabBar 默认保留品牌色，避免 App 的身份色被每部影片冲淡。
 * 想要整站跟随的是 X8 那条路：解算出的主色会同时经 `reportPosterSeed` 递出去，
 * 由 `useGlobalAccent` 在用户打开设置时挂到 `<html>`（默认关，关了就没有第二步）。
 * 主题切换时按新的页面底色重新派生（缓存的是海报主色，不是角色色）。
 */
import { onMounted, onUnmounted, ref, watch, type Ref } from 'vue';

import { useTheme } from '@/composables/useTheme';
import { reportPosterSeed } from '@/composables/useGlobalAccent';
import { applyPalette, clearPalette, paletteForPoster, type PaletteSeed } from '@/services/paletteService';

export function useScopedPalette(
  rootRef: Ref<HTMLElement | null>,
  posterUrl: Ref<string | null | undefined>,
  /** 海报所属源：带鉴权的源要靠它才知道该怎么出头取字节（D2），省略即按裸地址取 */
  sourceId?: Ref<string | null | undefined>,
): { seed: Ref<PaletteSeed | null> } {
  const { resolved } = useTheme();
  /** 海报主色：详情页的分段主色切换要在它基础上偏色相，所以对外暴露 */
  const seed = ref<PaletteSeed | null>(null);
  /** 换片 / 卸载后到达的旧结果不能覆盖当前状态 */
  let token = 0;

  function apply(): void {
    const el = rootRef.value;
    if (!el) return;
    if (!applyPalette(el, seed.value)) clearPalette(el);
  }

  async function load(url: string | null | undefined): Promise<void> {
    const current = ++token;
    seed.value = null;
    apply();
    const next = await paletteForPoster(url, sourceId?.value);
    if (current !== token) return;
    seed.value = next;
    apply();
    // 解算完成才对外公布：`load()` 开头那个临时的 `seed = null` 一旦递出去，
    // 全局强调色会在换片的瞬间闪回出厂色
    reportPosterSeed(next);
  }

  watch(posterUrl, (url) => void load(url), { immediate: true });
  watch(resolved, apply);

  onMounted(apply);
  onUnmounted(() => {
    token += 1;
  });

  return { seed };
}
