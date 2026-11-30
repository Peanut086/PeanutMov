import { beforeEach, describe, expect, it, vi } from 'vitest';

import { clearDoubanCache, getAllCategories } from '@/services/doubanService';
import { fetchCategoryPage, type DoubanItem as ApiDoubanItem } from '@/sources/douban/doubanClient';

vi.mock('@/sources/douban/doubanClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/sources/douban/doubanClient')>();
  return { ...actual, fetchCategoryPage: vi.fn() };
});

const fetchCategoryPageMock = vi.mocked(fetchCategoryPage);

function apiItem(id: string, title: string): ApiDoubanItem {
  return {
    id,
    title,
    type: 'movie',
    posterUrl: `https://img/${id}.jpg`,
    rating: 8.5,
    year: 2026,
    cardSubtitle: '2026 / 中国大陆 / 剧情',
    hasLinewatch: false,
    honor: null,
  };
}

beforeEach(() => {
  clearDoubanCache();
  fetchCategoryPageMock.mockReset();
});

describe('豆瓣榜单服务', () => {
  it('通过小程序 JSON 通道加载四个榜单并映射页面字段', async () => {
    fetchCategoryPageMock.mockImplementation(async (category) => ({
      items: [apiItem(category.key, `${category.name}条目`)],
      page: 1,
      total: 1,
      pageCount: 1,
    }));

    const categories = await getAllCategories();

    expect(categories.map((category) => category.name)).toEqual([
      '热门电影',
      '电影榜单',
      '热播剧集',
      '电视榜单',
    ]);
    expect(categories[0]?.items[0]).toMatchObject({
      id: 'hot_gaia',
      title: '热门电影条目',
      subtitle: '2026 / 中国大陆 / 剧情',
      year: '2026',
      rating: 8.5,
      posterUrl: 'https://img/hot_gaia.jpg',
      url: 'https://movie.douban.com/subject/hot_gaia/',
    });
    expect(fetchCategoryPageMock).toHaveBeenCalledTimes(4);
    expect(fetchCategoryPageMock.mock.calls.map(([category]) => category.key)).toEqual([
      'hot_gaia',
      'rank_list_movie',
      'tv_hot',
      'rank_list_tv',
    ]);
  });

  it('过滤空分类且不把空结果写入缓存', async () => {
    fetchCategoryPageMock.mockImplementation(async (category) => ({
      items: category.key === 'hot_gaia' ? [] : [apiItem(category.key, category.name)],
      page: 1,
      total: category.key === 'hot_gaia' ? 0 : 1,
      pageCount: 1,
    }));

    const first = await getAllCategories();
    expect(first.map((category) => category.name)).not.toContain('热门电影');

    fetchCategoryPageMock.mockImplementation(async (category) => ({
      items: [apiItem(category.key, category.name)],
      page: 1,
      total: 1,
      pageCount: 1,
    }));

    const second = await getAllCategories();
    expect(second.map((category) => category.name)).toContain('热门电影');
  });

  it('部分分类失败时保留可用榜单', async () => {
    fetchCategoryPageMock.mockImplementation(async (category) => {
      if (category.key === 'rank_list_movie') throw new Error('boom');
      return {
        items: [apiItem(category.key, category.name)],
        page: 1,
        total: 1,
        pageCount: 1,
      };
    });

    const categories = await getAllCategories();
    expect(categories).toHaveLength(3);
    expect(categories.map((category) => category.name)).not.toContain('电影榜单');
  });

  it('全部分类失败时抛出可重试错误而不是伪装成空数据', async () => {
    fetchCategoryPageMock.mockRejectedValue(new Error('network'));

    await expect(getAllCategories()).rejects.toMatchObject({
      code: 'E_SOURCE_UNAVAILABLE',
      message: '豆瓣榜单暂时无法加载，请检查网络后重试',
    });
  });
});
