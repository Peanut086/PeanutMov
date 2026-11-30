import { AppError } from '@/shared/errors';
import { logger } from '@/shared/logger';
import {
  DOUBAN_CATEGORIES,
  fetchCategoryPage,
  type DoubanItem as ApiDoubanItem,
} from '@/sources/douban/doubanClient';

const CACHE_TTL_MS = 30 * 60 * 1000;

export interface DoubanItem {
  id: string;
  title: string;
  subtitle?: string;
  year?: string;
  rating?: number;
  posterUrl?: string;
  url: string;
}

export interface DoubanCategory {
  name: string;
  items: DoubanItem[];
  fetchedAt: number;
}

interface CacheEntry {
  data: DoubanCategory;
  expiresAt: number;
}

const CATEGORY_CONFIG = [
  { key: 'hot_gaia', name: '热门电影', limit: 18 },
  { key: 'rank_list_movie', name: '电影榜单', limit: 18 },
  { key: 'tv_hot', name: '热播剧集', limit: 18 },
  { key: 'rank_list_tv', name: '电视榜单', limit: 18 },
] as const;

const cache = new Map<string, CacheEntry>();

function getCached(key: string): DoubanCategory | null {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    cache.delete(key);
    return null;
  }
  return entry.data;
}

function setCache(key: string, data: DoubanCategory): void {
  cache.set(key, {
    data,
    expiresAt: Date.now() + CACHE_TTL_MS,
  });
}

function toViewItem(item: ApiDoubanItem): DoubanItem {
  return {
    id: item.id,
    title: item.title,
    subtitle: item.cardSubtitle ?? undefined,
    year: item.year?.toString(),
    rating: item.rating ?? undefined,
    posterUrl: item.posterUrl ?? undefined,
    url: `https://movie.douban.com/subject/${item.id}/`,
  };
}

async function loadCategory(config: (typeof CATEGORY_CONFIG)[number]): Promise<DoubanCategory> {
  const cached = getCached(config.key);
  if (cached) return cached;

  const category = DOUBAN_CATEGORIES.find((entry) => entry.key === config.key)!;
  const page = await fetchCategoryPage(category, 1);
  const result: DoubanCategory = {
    name: config.name,
    items: page.items.slice(0, config.limit).map(toViewItem),
    fetchedAt: Date.now(),
  };

  if (result.items.length > 0) setCache(config.key, result);
  return result;
}

export async function getAllCategories(): Promise<DoubanCategory[]> {
  const results = await Promise.allSettled(CATEGORY_CONFIG.map(loadCategory));
  const fulfilled = results.filter(
    (result): result is PromiseFulfilledResult<DoubanCategory> => result.status === 'fulfilled',
  );

  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      logger.warn('豆瓣榜单分类加载失败', {
        name: CATEGORY_CONFIG[index]!.name,
        error: String(result.reason),
      });
    }
  });

  if (fulfilled.length === 0) {
    const firstError = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    throw new AppError('E_SOURCE_UNAVAILABLE', '豆瓣榜单暂时无法加载，请检查网络后重试', {
      cause: firstError?.reason,
    });
  }

  return fulfilled.map((result) => result.value).filter((category) => category.items.length > 0);
}

export function clearDoubanCache(): void {
  cache.clear();
}
