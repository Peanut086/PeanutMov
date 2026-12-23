/**
 * 媒体库「加载实况」的派生态（批次 C 引入，批次 D 抽离）
 *
 * 这批判断只吃 `libraryStore` / `sourceStore` 的现有状态，不产生新的事实——
 * 抽出来是为了让 `LibraryView` 的 setup 只留装配与交互，B1 视图体量棘轮也咬得住。
 *
 * 口径本身：
 * - 空态分六档，因为「分类接口坏了」「源压根不给分类」「给了分类但这一页是空的」
 *   是三条不同的处置路径，混成一句「该分类暂无内容」就把出路说没了；
 * - 分类与内容是两格独立状态：分类坏了出一条解释条，不等于内容页判死；
 * - 退回缓存必须写明来源并附本次回源失败的原文，不伪装成本次源数据。
 */
import { computed, type ComputedRef } from 'vue';

import { useToast } from '@/composables/useToast';
import { useLibraryStore } from '@/stores/libraryStore';
import { useSourceStore } from '@/stores/sourceStore';

export type LibraryEmptyReason =
  | 'no-source'
  | 'filtered'
  | 'category'
  | 'category-error'
  | 'search-only'
  | 'source';

export interface LibraryNotice {
  tone: 'warning' | 'info';
  text: string;
}

/**
 * @param filterCount 视图侧算好的生效筛选条目数（本地模式另有计数，故不在此重算，
 * 免得出现第二个「有没有在筛」的真相源）
 */
export function useLibraryDisclosure(input: { filterCount: ComputedRef<number> }) {
  const library = useLibraryStore();
  const sources = useSourceStore();
  const toast = useToast();

  /** 分类与内容是两格：分类坏了不牵连内容，但空态要能说清是谁没给数据 */
  const sourceEmptyReason = computed<LibraryEmptyReason>(() => {
    if (sources.enabledSources.length === 0) return 'no-source';
    if (input.filterCount.value > 0) return 'filtered';
    if (library.currentCategoryId) return 'category';
    if (library.categoryState === 'error') return 'category-error';
    if (library.categoryState === 'empty') return 'search-only';
    return 'source';
  });

  const categoryNotice = computed<LibraryNotice | null>(() => {
    if (library.categoryState === 'error') {
      return {
        tone: 'warning',
        text: `分类没能加载：${library.categoryError?.message ?? '源侧分类接口异常'}。下方内容不受影响，可继续浏览或按片名搜索。`,
      };
    }
    if (library.categoriesFromCache && library.categoryError) {
      return {
        tone: 'info',
        text: `分类来自上次保存的缓存（本次刷新失败：${library.categoryError.message}）`,
      };
    }
    return null;
  });

  const itemsNotice = computed<LibraryNotice | null>(() => {
    if (!library.itemsFromCache) return null;
    if (library.itemsCacheError) {
      return {
        tone: 'warning',
        text: `以下为本地缓存内容（本次未能从源刷新：${library.itemsCacheError.message}）`,
      };
    }
    return { tone: 'info', text: '以下为本地缓存内容，可能不是源上的最新列表' };
  });

  /**
   * 错误态补充说明（AC-110 / 17.6.4）：自动切换只会发生一次；手动选源则压根不换。
   * 停在错误态时明确告诉用户还有其它源可用，把决定权交回用户。
   */
  const errorHint = computed(() => {
    if (library.error?.code === 'E_SOURCE_DISABLED') {
      return '可能原因：该源已被禁用。请在源管理中启用，或切换其他源。';
    }
    const alternatives = sources.enabledSources.filter(
      (source) => source.id !== sources.currentSourceId && source.health === 'ok',
    );
    if (library.fallbackPolicy === 'manual') {
      return alternatives.length > 0
        ? `这个源是你手动选中的，失败时不会自动换到别的源。可切换其他源（当前有 ${alternatives.length} 条标记为正常）。`
        : '这个源是你手动选中的，且没有其他标记为正常的线路。请到源管理检查或新增源。';
    }
    if (alternatives.length > 0) {
      return `可能原因：该线路已失效。可手动切换其他源（当前有 ${alternatives.length} 条可用线路）。`;
    }
    return '可能原因：该线路已失效，且没有其他可用线路。请到源管理检查或新增源。';
  });

  async function retryCategories(): Promise<void> {
    await library.loadCategories(true);
    if (library.categoryState === 'error') {
      toast.error(library.categoryError?.message ?? '分类仍然加载失败');
    }
  }

  return { sourceEmptyReason, categoryNotice, itemsNotice, errorHint, retryCategories };
}
